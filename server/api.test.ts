/**
 * Tes API. Setiap tes memakai basis data sementara sendiri.
 * Jalankan: npx vitest run server/api.test.ts
 */
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join as pathJoin } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'

let app: { fetch: (req: Request) => Response | Promise<Response> }
let dir: string

beforeAll(async () => {
  dir = mkdtempSync(pathJoin(tmpdir(), 'wjw-'))
  process.env.WJW_DB = pathJoin(dir, 'test.sqlite')
  process.env.WJW_SUPERADMIN_PASSWORD = 'super-secret'
  process.env.WJW_NO_LISTEN = '1'
  const mod = await import('./index.js')
  app = mod.app
})

afterAll(() => {
  rmSync(dir, { recursive: true, force: true })
})

const BASE = 'http://x'

async function call(
  method: string,
  path: string,
  body?: unknown,
  token?: string,
) {
  const res = await app.fetch(
    new Request(BASE + path, {
      method,
      headers: {
        'content-type': 'application/json',
        ...(token ? { Authorization: `Bearer ${token}` } : {}),
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    }),
  )
  const text = await res.text()
  return { status: res.status, body: text ? JSON.parse(text) : null }
}

let seq = 0
async function makeAdmin() {
  seq += 1
  const r = await call('POST', '/api/auth/register', {
    name: `Admin${seq}`,
    phone: `0811${String(seq).padStart(9, '0')}`,
    email: `admin${seq}@x.id`,
    password: 'secret123',
    house: 'C12',
    mode: 'create',
    communityName: `RW ${seq}`,
    city: 'Bandung',
  })
  if (!r.body?.token)
    throw new Error(`makeAdmin gagal: ${r.status} ${JSON.stringify(r.body)}`)
  return {
    token: r.body.token as string,
    id: r.body.member.id as string,
    name: r.body.member.name as string,
    communityId: r.body.member.communityId as string,
  }
}

async function join(communityId: string, role?: string, adminToken?: string) {
  seq += 1
  const email = `user${seq}@x.id`
  const r = await call('POST', '/api/auth/register', {
    name: `User${seq}`,
    phone: `0822${String(seq).padStart(9, '0')}`,
    email,
    password: 'secret123',
    house: `B${seq}`,
    mode: 'join',
    communityId,
  })
  if (!r.body?.member)
    throw new Error(`join gagal: ${r.status} ${JSON.stringify(r.body)}`)
  const id = r.body.member.id as string
  if (role && adminToken) {
    await call('POST', `/api/members/${id}/decide`, { decision: 'accept', role }, adminToken)
  }
  // login ulang agar token membawa peran terbaru
  const login = await call('POST', '/api/auth/login', {
    identifier: email,
    password: 'secret123',
  })
  if (!login.body?.token)
    throw new Error(`login gagal: ${login.status} ${JSON.stringify(login.body)}`)
  return { id, token: login.body.token as string }
}

describe('autentikasi', () => {
  it('menutup aplikasi publik dari embedding/clickjacking secara default', async () => {
    const res = await app.fetch(new Request(BASE + '/api/health'))
    expect(res.headers.get('X-Frame-Options')).toBe('DENY')
    expect(res.headers.get('Content-Security-Policy')).toContain("frame-ancestors 'none'")
  })

  it('menolak payload API yang terlalu besar sebelum diproses', async () => {
    const huge = 'x'.repeat(2 * 1024 * 1024)
    const response = await call('POST', '/api/auth/login', { identifier: huge, password: 'x' })
    expect(response.status).toBe(413)
    expect(response.body).toEqual({ error: 'payload_too_large' })
  })

  it('tidak pernah mengembalikan sandi atau hash-nya', async () => {
    const a = await makeAdmin()
    const me = await call('GET', '/api/me', undefined, a.token)
    expect(JSON.stringify(me.body)).not.toContain('password')
    expect(JSON.stringify(me.body)).not.toContain('$2a$')
  })

  it('mengenkripsi profil darurat lama yang tersimpan sebagai plaintext', async () => {
    const member = await makeAdmin()
    const { db, migrateLegacyEmergencyProfiles } = await import('./db.js')
    const { decryptSensitiveJson } = await import('./crypto.js')
    const previousKey = process.env.WJW_DATA_ENCRYPTION_KEY
    process.env.WJW_DATA_ENCRYPTION_KEY = 'AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA='
    const profile = { allergies: ['penicillin'], bloodType: 'O+' }
    db.prepare('UPDATE members SET emergency=? WHERE id=?').run(
      JSON.stringify(profile),
      member.id,
    )

    try {
      migrateLegacyEmergencyProfiles()
      const stored = db.prepare('SELECT emergency FROM members WHERE id=?')
        .get(member.id) as { emergency: string }
      expect(stored.emergency.startsWith('enc:v1:')).toBe(true)
      expect(decryptSensitiveJson(stored.emergency)).toEqual(profile)
      // Migrasi idempoten: boot berikutnya tidak mengubah ciphertext.
      migrateLegacyEmergencyProfiles()
      const again = db.prepare('SELECT emergency FROM members WHERE id=?')
        .get(member.id) as { emergency: string }
      expect(again.emergency).toBe(stored.emergency)
    } finally {
      if (previousKey === undefined) delete process.env.WJW_DATA_ENCRYPTION_KEY
      else process.env.WJW_DATA_ENCRYPTION_KEY = previousKey
    }
  })

  it('menyimpan sandi sebagai hash bcrypt, bukan teks biasa', async () => {
    seq += 1
    await call('POST', '/api/auth/register', {
      name: 'Hash', phone: '0899000001', email: 'hash@x.id',
      password: 'rahasia-sekali', house: 'A1', mode: 'create', communityName: 'RW Hash',
    })
    const { db } = await import('./db.js')
    const row = db.prepare('SELECT password_hash FROM members WHERE email=?')
      .get('hash@x.id') as { password_hash: string }
    expect(row.password_hash).not.toBe('rahasia-sekali')
    expect(row.password_hash.startsWith('$2')).toBe(true)
  })

  it('menolak sandi salah dan email tak dikenal', async () => {
    const a = await makeAdmin()
    const me = await call('GET', '/api/me', undefined, a.token)
    const email = me.body.member.email
    expect((await call('POST', '/api/auth/login', { identifier: email, password: 'x' })).status).toBe(401)
    expect((await call('POST', '/api/auth/login', { identifier: 'nobody@x.id', password: 'y' })).status).toBe(401)
  })

  it('menolak akses tanpa token', async () => {
    expect((await call('GET', '/api/state')).status).toBe(401)
  })

  it('menolak email dan telepon ganda', async () => {
    const a = await makeAdmin()
    const me = await call('GET', '/api/me', undefined, a.token)
    const dup = await call('POST', '/api/auth/register', {
      name: 'Dup', phone: '0899999991', email: me.body.member.email,
      password: 'secret123', house: 'X', mode: 'join', communityId: a.communityId,
    })
    expect(dup.status).toBe(409)
    expect(dup.body.error).toBe('errEmailTaken')
  })

  it('logout membatalkan token', async () => {
    const a = await makeAdmin()
    await call('POST', '/api/auth/logout', {}, a.token)
    expect((await call('GET', '/api/state', undefined, a.token)).status).toBe(401)
  })
})

describe('data lintas perangkat', () => {
  it('admin melihat pendaftar yang dibuat dari perangkat lain', async () => {
    const a = await makeAdmin()
    await join(a.communityId)
    const state = await call('GET', '/api/state', undefined, a.token)
    const pending = state.body.members.filter(
      (m: { status: string }) => m.status === 'pending',
    )
    expect(pending).toHaveLength(1)
  })

  it('anggota yang disetujui langsung aktif di sesinya sendiri', async () => {
    const a = await makeAdmin()
    const u = await join(a.communityId, 'satpam', a.token)
    const me = await call('GET', '/api/me', undefined, u.token)
    expect(me.body.member.role).toBe('satpam')
    expect(me.body.member.status).toBe('active')
  })
})

describe('otorisasi peran', () => {
  it('warga tidak boleh menyetujui anggota', async () => {
    const a = await makeAdmin()
    const w = await join(a.communityId, 'warga', a.token)
    const other = await join(a.communityId)
    const r = await call('POST', `/api/members/${other.id}/decide`, { decision: 'accept' }, w.token)
    expect(r.status).toBe(403)
  })

  it('warga tidak boleh mengubah area lingkungan', async () => {
    const a = await makeAdmin()
    const w = await join(a.communityId, 'warga', a.token)
    expect((await call('PUT', '/api/community/area', { area: [] }, w.token)).status).toBe(403)
  })

  it('admin lingkungan lain tidak boleh menyentuh anggota kita', async () => {
    const a = await makeAdmin()
    const b = await makeAdmin()
    const target = await join(a.communityId)
    const r = await call('POST', `/api/members/${target.id}/decide`, { decision: 'accept' }, b.token)
    expect(r.status).toBe(403)
  })

  it('anggota pending tidak melihat data anggota lain', async () => {
    const a = await makeAdmin()
    seq += 1
    const reg = await call('POST', '/api/auth/register', {
      name: 'Pend', phone: `0813000${seq}`, email: `pend${seq}@x.id`,
      password: 'secret123', house: 'P1', mode: 'join', communityId: a.communityId,
    })
    const state = await call('GET', '/api/state', undefined, reg.body.token)
    expect(state.body.members).toEqual([])
  })
})

describe('privasi profil darurat', () => {
  it('tidak memasukkan profil medis ke daftar anggota, tetapi memberikannya ke petugas pada snapshot SOS', async () => {
    const a = await makeAdmin()
    await call('PUT', '/api/me/profile', { emergency: { bloodType: 'O' } }, a.token)
    const w = await join(a.communityId, 'warga', a.token)
    const g = await join(a.communityId, 'satpam', a.token)

    const asWarga = await call('GET', '/api/state', undefined, w.token)
    const adminSeenByWarga = asWarga.body.members.find((m: { id: string }) => m.id === a.id)
    expect(adminSeenByWarga.emergency).toBeUndefined()

    const asGuard = await call('GET', '/api/state', undefined, g.token)
    const adminSeenByGuard = asGuard.body.members.find((m: { id: string }) => m.id === a.id)
    expect(adminSeenByGuard.emergency).toBeUndefined()

    await call('POST', '/api/alerts', { category: 'medical' }, a.token)
    const guardAfterSos = await call('GET', '/api/state', undefined, g.token)
    const sos = guardAfterSos.body.reports.find((r: { kind: string }) => r.kind === 'sos')
    expect(sos.snapshot).toMatchObject({ name: a.name, bloodType: 'O' })

    const rootLogin = await call('POST', '/api/auth/login', {
      identifier: 'tarafk1972@gmail.com', password: 'super-secret',
    })
    const rootState = await call('GET', '/api/state', undefined, rootLogin.body.token)
    const adminSeenByRoot = rootState.body.members.find((m: { id: string }) => m.id === a.id)
    expect(adminSeenByRoot.emergency).toBeUndefined()
  })

  it('kontak pribadi anggota lain tidak bocor', async () => {
    const a = await makeAdmin()
    const w = await join(a.communityId, 'warga', a.token)
    await call('POST', '/api/contacts', { name: 'Ibu Warga', phone: '0899', kind: 'family' }, w.token)
    const asAdmin = await call('GET', '/api/state', undefined, a.token)
    const names = asAdmin.body.contacts.map((x: { name: string }) => x.name)
    expect(names).not.toContain('Ibu Warga')
  })
})

describe('peringatan darurat', () => {
  it('menyimpan lokasi, snapshot profil dan penerima', async () => {
    const a = await makeAdmin()
    await join(a.communityId, 'satpam', a.token)
    const r = await call('POST', '/api/alerts',
      { category: 'medical', at: { lat: -6.98, lng: 107.51 }, accuracy: 10 }, a.token)
    expect(r.status).toBe(201)
    const rep = r.body.report
    expect(rep.live).toBe(true)
    expect(rep.track).toHaveLength(1)
    expect(rep.snapshot.name).toBeTruthy()
    expect(rep.recipients.length).toBeGreaterThan(0)
  })

  it('penerima di perangkat lain melihat peringatan itu', async () => {
    const a = await makeAdmin()
    const g = await join(a.communityId, 'satpam', a.token)
    await call('POST', '/api/alerts', { category: 'fire', at: { lat: 1, lng: 1 } }, a.token)
    const state = await call('GET', '/api/state', undefined, g.token)
    const live = state.body.reports.filter((x: { live: boolean }) => x.live)
    expect(live.length).toBe(1)
  })

  it('hanya pemilik yang boleh mengirim lokasi langsung', async () => {
    const a = await makeAdmin()
    const g = await join(a.communityId, 'satpam', a.token)
    const r = await call('POST', '/api/alerts', { category: 'other', at: { lat: 1, lng: 1 } }, a.token)
    const id = r.body.report.id
    expect((await call('POST', `/api/alerts/${id}/location`, { lat: 2, lng: 2 }, g.token)).status).toBe(403)
    expect((await call('POST', `/api/alerts/${id}/location`, { lat: 2, lng: 2 }, a.token)).status).toBe(200)
  })

  it('mengabaikan titik ganda dan berhenti setelah ditutup', async () => {
    const a = await makeAdmin()
    const r = await call('POST', '/api/alerts', { category: 'other', at: { lat: 1, lng: 1 } }, a.token)
    const id = r.body.report.id
    await call('POST', `/api/alerts/${id}/location`, { lat: 1, lng: 1 }, a.token)
    await call('POST', `/api/alerts/${id}/location`, { lat: 2, lng: 2 }, a.token)
    await call('POST', `/api/alerts/${id}/close`, {}, a.token)
    await call('POST', `/api/alerts/${id}/location`, { lat: 3, lng: 3 }, a.token)

    const s = await call('GET', '/api/state', undefined, a.token)
    const rep = s.body.reports.find((x: { id: string }) => x.id === id)
    expect(rep.track).toHaveLength(2)
    expect(rep.live).toBe(false)
  })

  it('mencatat siapa yang merespons', async () => {
    const a = await makeAdmin()
    const g = await join(a.communityId, 'satpam', a.token)
    const r = await call('POST', '/api/alerts', { category: 'other', at: null }, a.token)
    const id = r.body.report.id
    await call('POST', `/api/alerts/${id}/ack`, {}, g.token)
    const s = await call('GET', '/api/state', undefined, a.token)
    const rep = s.body.reports.find((x: { id: string }) => x.id === id)
    expect(rep.status).toBe('ack')
    expect(rep.responders).toContain(g.id)
  })
})

describe('ronda satpam', () => {
  async function withCheckpoint() {
    const a = await makeAdmin()
    const g = await join(a.communityId, 'satpam', a.token)
    await call('POST', '/api/checkpoints',
      { name: 'Pos 1', lat: -6.98, lng: 107.51, radiusM: 50 }, a.token)
    return { a, g }
  }

  it('menolak ronda dari luar radius dan menyebut jaraknya', async () => {
    const { g } = await withCheckpoint()
    const r = await call('POST', '/api/patrol/log', { lat: -6.99, lng: 107.53 }, g.token)
    expect(r.status).toBe(422)
    expect(r.body.error).toBe('errTooFar')
    expect(r.body.distanceM).toBeGreaterThan(50)
  })

  it('mencatat ronda saat berada di titik', async () => {
    const { g } = await withCheckpoint()
    const r = await call('POST', '/api/patrol/log', { lat: -6.98, lng: 107.51 }, g.token)
    expect(r.status).toBe(201)
    expect(r.body.log.checkpointName).toBe('Pos 1')
    expect(r.body.log.insideRadius).toBe(true)
  })

  it('mencegah dobel-catat dalam 5 menit', async () => {
    const { g } = await withCheckpoint()
    await call('POST', '/api/patrol/log', { lat: -6.98, lng: 107.51 }, g.token)
    const dup = await call('POST', '/api/patrol/log', { lat: -6.98, lng: 107.51 }, g.token)
    expect(dup.status).toBe(409)
  })

  it('warga biasa tidak boleh mencatat ronda', async () => {
    const { a } = await withCheckpoint()
    const w = await join(a.communityId, 'warga', a.token)
    const r = await call('POST', '/api/patrol/log', { lat: -6.98, lng: 107.51 }, w.token)
    expect(r.status).toBe(403)
  })

  it('admin melihat log ronda satpam', async () => {
    const { a, g } = await withCheckpoint()
    await call('POST', '/api/patrol/log', { lat: -6.98, lng: 107.51 }, g.token)
    const s = await call('GET', '/api/state', undefined, a.token)
    expect(s.body.patrolLogs).toHaveLength(1)
  })
})

describe('otorisasi role admin', () => {
  it('hanya pendiri tenant yang dapat memberikan atau mengundang admin', async () => {
    const founder = await makeAdmin()
    const invitation = await call(
      'POST',
      '/api/invites',
      { role: 'admin', days: 7 },
      founder.token,
    )
    expect(invitation.status).toBe(201)

    seq += 1
    const registration = await call('POST', '/api/auth/register', {
      name: 'Admin Kedua',
      phone: `0817000${seq}`,
      email: `admin-kedua-${seq}@x.id`,
      password: 'secret123',
      house: 'A2',
      mode: 'join',
      communityId: founder.communityId,
      inviteCode: invitation.body.invite.code,
    })
    expect(registration.status).toBe(201)
    await call(
      'POST',
      `/api/members/${registration.body.member.id}/decide`,
      { decision: 'accept', role: 'admin' },
      founder.token,
    )
    const secondAdminToken = registration.body.token as string

    const warga = await join(founder.communityId, 'warga', founder.token)
    expect(
      (await call(
        'POST',
        `/api/members/${warga.id}/role`,
        { role: 'admin' },
        secondAdminToken,
      )).status,
    ).toBe(403)

    expect(
      (await call(
        'POST',
        '/api/invites',
        { role: 'admin' },
        secondAdminToken,
      )).status,
    ).toBe(403)
  })

  it('admin non-pendiri tidak dapat menyetujui pendaftar sebagai admin', async () => {
    const founder = await makeAdmin()
    const invitation = await call('POST', '/api/invites', { role: 'admin' }, founder.token)
    seq += 1
    const second = await call('POST', '/api/auth/register', {
      name: 'Admin Kedua',
      phone: `0817001${seq}`,
      email: `admin-decide-${seq}@x.id`,
      password: 'secret123',
      house: 'A2',
      mode: 'join',
      communityId: founder.communityId,
      inviteCode: invitation.body.invite.code,
    })
    await call(
      'POST',
      `/api/members/${second.body.member.id}/decide`,
      { decision: 'accept', role: 'admin' },
      founder.token,
    )
    const secondAdminToken = second.body.token as string

    seq += 1
    const pending = await call('POST', '/api/auth/register', {
      name: 'Calon Admin',
      phone: `0817002${seq}`,
      email: `pending-admin-${seq}@x.id`,
      password: 'secret123',
      house: 'A3',
      mode: 'join',
      communityId: founder.communityId,
    })
    const denied = await call(
      'POST',
      `/api/members/${pending.body.member.id}/decide`,
      { decision: 'accept', role: 'admin' },
      secondAdminToken,
    )
    expect(denied.status).toBe(403)
  })
})

describe('undangan', () => {
  it('kode undangan TETAP butuh persetujuan admin', async () => {
    const a = await makeAdmin()
    const inv = await call('POST', '/api/invites', { role: 'satpam', days: 7 }, a.token)
    const code = inv.body.invite.code
    seq += 1
    const reg = await call('POST', '/api/auth/register', {
      name: 'Undangan', phone: `0814000${seq}`, email: `inv${seq}@x.id`,
      password: 'secret123', house: 'U1', mode: 'join',
      communityId: a.communityId, inviteCode: code,
    })
    expect(reg.body.member.status).toBe('pending')
    expect(reg.body.member.role).toBe('satpam')
    expect(reg.body.member.joinMethod).toBe('invite')
  })

  it('kode dicabut tidak bisa dipakai', async () => {
    const a = await makeAdmin()
    const inv = await call('POST', '/api/invites', { role: 'warga' }, a.token)
    await call('DELETE', `/api/invites/${inv.body.invite.id}`, undefined, a.token)
    const look = await call('GET', `/api/invites/${inv.body.invite.code}`)
    expect(look.status).toBe(404)
  })

  it('warga tidak boleh membuat undangan', async () => {
    const a = await makeAdmin()
    const w = await join(a.communityId, 'warga', a.token)
    expect((await call('POST', '/api/invites', { role: 'admin' }, w.token)).status).toBe(403)
  })
})

describe('superadmin', () => {
  it('memakai sandi dari environment, bukan bawaan', async () => {
    const ok = await call('POST', '/api/auth/login', {
      identifier: 'tarafk1972@gmail.com', password: 'super-secret',
    })
    expect(ok.status).toBe(200)
    expect(ok.body.member.role).toBe('superadmin')
    const bad = await call('POST', '/api/auth/login', {
      identifier: 'tarafk1972@gmail.com', password: 'superadmin',
    })
    expect(bad.status).toBe(401)
  })
})

describe('pemulihan akses superadmin', () => {
  it('menerapkan ulang sandi dari environment pada server yang sudah punya akun', async () => {
    const { db, ensureSuperadmin, hashPassword, verifyPassword } = await import('./db.js')

    // Simulasi akun terkunci: sandi acak yang catatannya hilang.
    db.prepare('UPDATE members SET password_hash=? WHERE id=?').run(
      hashPassword('sandi-acak-yang-hilang'),
      'superadmin',
    )
    const before = db
      .prepare('SELECT password_hash h FROM members WHERE id=?')
      .get('superadmin') as { h: string }
    expect(verifyPassword('super-secret', before.h)).toBe(false)

    /*
     * Memulihkan akses: operator menuliskan sandi di .env lalu menjalankan
     * ulang server.
     *
     * Nilai .env hanya diterapkan bila BERUBAH — sandi yang sama tidak
     * ditulis ulang, supaya hasil `npm run reset-password` tidak terhapus
     * diam-diam pada setiap boot. Di sini .env memang sudah berisi
     * 'super-secret', jadi tiru pergantiannya: ke nilai lain dulu, lalu
     * kembali, persis seperti operator yang mengganti isi .env.
     */
    const semula = process.env.WJW_SUPERADMIN_PASSWORD
    process.env.WJW_SUPERADMIN_PASSWORD = 'sandi-antara-sementara'
    ensureSuperadmin()
    process.env.WJW_SUPERADMIN_PASSWORD = 'super-secret'
    ensureSuperadmin()
    process.env.WJW_SUPERADMIN_PASSWORD = semula
    const after = db
      .prepare('SELECT password_hash h FROM members WHERE id=?')
      .get('superadmin') as { h: string }
    expect(verifyPassword('super-secret', after.h)).toBe(true)

    const login = await call('POST', '/api/auth/login', {
      identifier: 'tarafk1972@gmail.com',
      password: 'super-secret',
    })
    expect(login.status).toBe(200)
  })

  it('reset-password mengganti sandi dan mencabut sesi lama', async () => {
    const a = await makeAdmin()
    const me = await call('GET', '/api/me', undefined, a.token)
    const email = me.body.member.email

    const { db, hashPassword } = await import('./db.js')
    const sessionsBefore = db
      .prepare('SELECT count(*) n FROM sessions WHERE member_id=?')
      .get(a.id) as { n: number }
    expect(sessionsBefore.n).toBeGreaterThan(0)

    // Yang dilakukan skrip reset-password:
    db.prepare('UPDATE members SET password_hash=? WHERE id=?').run(
      hashPassword('sandi-baru-123'),
      a.id,
    )
    db.prepare('DELETE FROM sessions WHERE member_id=?').run(a.id)

    // token lama tidak berlaku
    expect((await call('GET', '/api/me', undefined, a.token)).status).toBe(401)
    // sandi baru berhasil
    const login = await call('POST', '/api/auth/login', {
      identifier: email,
      password: 'sandi-baru-123',
    })
    expect(login.status).toBe(200)
  })
})

/**
 * Nama lingkungan tidak boleh berasal dari nama pendaftarnya.
 * Aturan ini juga dijaga di server, agar tidak bisa dilewati lewat API.
 */
describe('nama lingkungan', () => {
  it('menolak nama kosong', async () => {
    const r = await call('POST', '/api/auth/register', {
      name: 'Budi Santoso',
      phone: '081900000101',
      email: 'cn1@x.id',
      password: 'rahasia123',
      house: 'A1',
      mode: 'create',
      communityName: '   ',
    })
    expect(r.status).toBe(400)
    expect(r.body.error).toBe('errCommunityName')
  })

  it('menolak nama yang sama dengan nama pendaftar', async () => {
    const r = await call('POST', '/api/auth/register', {
      name: 'Budi Santoso',
      phone: '081900000102',
      email: 'cn2@x.id',
      password: 'rahasia123',
      house: 'A1',
      mode: 'create',
      communityName: 'budi santoso',
    })
    expect(r.status).toBe(400)
    expect(r.body.error).toBe('errCommunityNameIsPerson')
  })

  it('menerima nama tempat dan menjadikan pendaftarnya Admin', async () => {
    const r = await call('POST', '/api/auth/register', {
      name: 'Budi Santoso',
      phone: '081900000103',
      email: 'cn3@x.id',
      password: 'rahasia123',
      house: 'A1',
      mode: 'create',
      communityName: 'RW 07 Griya Soreang',
    })
    expect(r.status).toBe(201)
    expect(r.body.member.role).toBe('admin')

    const { db } = await import('./db.js')
    const row = db
      .prepare('SELECT name FROM communities WHERE id=?')
      .get(r.body.member.communityId) as { name: string }
    expect(row.name).toBe('RW 07 Griya Soreang')
    expect(row.name).not.toBe(r.body.member.name)
  })
})

/** Mengganti nama lingkungan lewat API, dan memperbaiki data lama. */
describe('ganti nama lingkungan', () => {
  it('admin bisa menggantinya, dan tampil bagi warganya', async () => {
    const a = await makeAdmin()
    const r = await call('PUT', '/api/community/name', { name: 'RW 12 Melati' }, a.token)
    expect(r.status).toBe(200)

    const st = await call('GET', '/api/state', undefined, a.token)
    expect(st.body.community.name).toBe('RW 12 Melati')
  })

  it('menolak nama kosong tanpa merusak nama lama', async () => {
    const a = await makeAdmin()
    const sebelum = (await call('GET', '/api/state', undefined, a.token)).body.community
      .name

    const r = await call('PUT', '/api/community/name', { name: '  ' }, a.token)
    expect(r.status).toBe(400)
    expect(r.body.error).toBe('errCommunityName')

    const sesudah = (await call('GET', '/api/state', undefined, a.token)).body.community
      .name
    expect(sesudah).toBe(sebelum)
  })

  it('menolak nama yang sama dengan nama adminnya', async () => {
    const a = await makeAdmin()
    const me = await call('GET', '/api/me', undefined, a.token)
    const r = await call(
      'PUT',
      '/api/community/name',
      { name: me.body.member.name },
      a.token,
    )
    expect(r.status).toBe(400)
    expect(r.body.error).toBe('errCommunityNameIsPerson')
  })

  it('warga biasa tidak boleh menggantinya', async () => {
    const a = await makeAdmin()
    const w = await call('POST', '/api/auth/register', {
      name: 'Warga Biasa',
      phone: '081911110001',
      email: 'wb1@x.id',
      password: 'rahasia123',
      house: 'B2',
      mode: 'join',
      communityId: a.communityId,
    })
    const r = await call(
      'PUT',
      '/api/community/name',
      { name: 'Diubah Warga' },
      w.body.token,
    )
    expect(r.status).toBe(403)
  })

  it('memberi nama sementara pada lingkungan lama yang tanpa nama', async () => {
    const a = await makeAdmin()
    const { db, fixUnnamedCommunities } = await import('./db.js')

    // Tiru data dari versi lama yang menerima nama kosong.
    db.prepare("UPDATE communities SET name='' WHERE id=?").run(a.communityId)

    expect(fixUnnamedCommunities()).toBeGreaterThan(0)

    const row = db
      .prepare('SELECT name FROM communities WHERE id=?')
      .get(a.communityId) as { name: string }
    expect(row.name.trim()).not.toBe('')
  })
})

/**
 * Ronda: GPS ponsel yang meleset tidak boleh menolak satpam yang memang
 * sudah berada di titiknya.
 */
describe('toleransi GPS saat menandai ronda', () => {
  const POS = { lat: -6.9829, lng: 107.5197 }
  const utara = (m: number) => ({ lat: POS.lat + m / 111_320, lng: POS.lng })

  async function siapkan() {
    const a = await makeAdmin()
    const cp = await call(
      'POST',
      '/api/checkpoints',
      { name: 'Pos Utama', lat: POS.lat, lng: POS.lng, radiusM: 30 },
      a.token,
    )
    expect(cp.status).toBe(201)
    return a
  }

  it('menerima catatan walau GPS melaporkan 45 m dari titik', async () => {
    const a = await siapkan()
    const r = await call(
      'POST',
      '/api/patrol/log',
      { ...utara(45), accuracy: 30 },
      a.token,
    )
    expect(r.status).toBe(201)
  })

  it('menolak bila GPS akurat dan satpam memang di luar radius', async () => {
    const a = await siapkan()
    const r = await call(
      'POST',
      '/api/patrol/log',
      { ...utara(45), accuracy: 2 },
      a.token,
    )
    expect(r.status).toBe(422)
    expect(r.body.error).toBe('errTooFar')
  })

  it('tetap menolak jarak yang jauh sekalipun GPS mengaku sangat buruk', async () => {
    const a = await siapkan()
    const r = await call(
      'POST',
      '/api/patrol/log',
      { ...utara(500), accuracy: 100000 },
      a.token,
    )
    expect(r.status).toBe(422)
  })
})
