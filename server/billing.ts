/**
 * Penagihan langganan lewat email + konfirmasi manual.
 *
 * Pembayaran memakai satu cara saja: QRIS ShopeePay.
 *
 * Alurnya:
 *   1. Sistem membuat tagihan berikut NOMOR REFERENSI tetap, lalu
 *      mengirim email berisi QRIS dan nomor tersebut.
 *   2. Admin memindai QRIS, membayar, dan mencantumkan nomor referensi
 *      pada catatan/berita pembayaran.
 *   3. Admin menekan "Saya sudah bayar" di aplikasi.
 *   4. Superadmin mencocokkan dengan mutasi ShopeePay lalu menyetujui.
 *
 * Nomor referensi ditentukan sistem, bukan diisi admin — supaya setiap
 * pembayaran bisa dicocokkan dengan pasti dan tidak bisa dipalsukan.
 */
import { DAY, audit, db, now, uid } from './db.js'

/** Harga langganan (Rupiah). */
export const PRICE_MONTHLY = Number(process.env.WJW_PRICE_MONTHLY ?? 149000)
export const PRICE_YEARLY = Number(process.env.WJW_PRICE_YEARLY ?? 1490000)

/** Berapa lama tagihan berlaku sebelum dianggap kedaluwarsa. */
export const INVOICE_VALID_DAYS = Number(process.env.WJW_INVOICE_DAYS ?? 14)

/** Nama pemilik akun QRIS ShopeePay. */
export const QRIS_NAME = process.env.WJW_QRIS_NAME ?? ''

/** Nomor HP terdaftar pada akun QRIS (untuk verifikasi manual). */
export const QRIS_PHONE = process.env.WJW_QRIS_PHONE ?? ''

/**
 * Berkas gambar QRIS yang dilayani di /qris.png.
 * Ditaruh di public/ agar bisa ditampilkan di aplikasi dan email.
 */
export const QRIS_IMAGE_URL =
  process.env.WJW_QRIS_IMAGE_URL ?? '/qris.png'

/** Keterangan tambahan bila QRIS belum disiapkan. */
export const PAYMENT_INFO = process.env.WJW_PAYMENT_INFO ?? ''

export function priceOf(plan: 'monthly' | 'yearly'): number {
  return plan === 'monthly' ? PRICE_MONTHLY : PRICE_YEARLY
}

export interface InvoiceRow {
  id: string
  community_id: string
  member_id: string
  plan: string
  amount: number
  /** pending → awaiting_verification → paid | rejected | expired */
  status: string
  /** Nomor referensi tetap, ditentukan sistem saat tagihan dibuat. */
  reference: string
  /** Catatan dari superadmin saat menolak. */
  note: string | null
  created_at: number
  expires_at: number | null
  claimed_at: number | null
  paid_at: number | null
  verified_by: string | null
  created_by: string
}

/** Nomor tagihan yang mudah disebut lewat telepon atau WhatsApp. */
export function invoiceNumber(communityId: string, at: number): string {
  const d = new Date(at)
  const ym = `${d.getFullYear()}${String(d.getMonth() + 1).padStart(2, '0')}`
  // Buang karakter non-alfanumerik: id acak bisa memuat '-' dan '_',
  // yang membuat nomor tagihan seperti "WJW-202608--8BKG".
  const suffix = communityId.replace(/[^a-zA-Z0-9]/g, '').slice(-5).toUpperCase()
  return `WJW-${ym}-${suffix}`
}

/**
 * Nomor referensi pembayaran — ditentukan sistem dan tidak bisa diubah.
 * Dicantumkan admin pada catatan pembayaran QRIS agar mudah dicocokkan.
 *
 * Sengaja pendek (8 karakter) supaya muat di kolom catatan ShopeePay dan
 * mudah diketik ulang, tetapi tetap unik lewat pengecekan basis data.
 */
export function generateReference(): string {
  // Tanpa huruf/angka rancu (O/0, I/1) karena akan diketik manual.
  const ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'
  for (let attempt = 0; attempt < 20; attempt++) {
    let code = 'WJW'
    for (let i = 0; i < 5; i++) {
      code += ALPHABET[Math.floor(Math.random() * ALPHABET.length)]
    }
    const taken = db.prepare('SELECT 1 FROM invoices WHERE reference=?').get(code)
    if (!taken) return code
  }
  // Sangat kecil kemungkinannya; jatuh ke id acak agar tidak pernah gagal.
  return `WJW${uid('').slice(-5).toUpperCase()}`
}

export interface CreateInvoiceInput {
  communityId: string
  memberId: string
  plan: 'monthly' | 'yearly'
}

/** Buat tagihan baru berstatus pending. */
export function createInvoice(input: CreateInvoiceInput): InvoiceRow {
  const id = uid('inv_')
  const createdAt = now()
  const amount = priceOf(input.plan)

  const reference = generateReference()

  db.prepare(
    `INSERT INTO invoices
     (id, community_id, member_id, plan, amount, status, reference,
      created_at, expires_at, created_by)
     VALUES (?,?,?,?,?,'pending',?,?,?,?)`,
  ).run(
    id,
    input.communityId,
    input.memberId,
    input.plan,
    amount,
    reference,
    createdAt,
    createdAt + INVOICE_VALID_DAYS * DAY,
    input.memberId,
  )

  audit(input.communityId, input.memberId, 'billing.invoice', `${input.plan} ${amount}`)
  return getInvoice(id)!
}

export function getInvoice(id: string): InvoiceRow | null {
  return (
    (db.prepare('SELECT * FROM invoices WHERE id=?').get(id) as
      | InvoiceRow
      | undefined) ?? null
  )
}

/** Tagihan yang masih menunggu pembayaran untuk satu klaster. */
export function openInvoiceOf(communityId: string): InvoiceRow | null {
  return (
    (db
      .prepare(
        `SELECT * FROM invoices WHERE community_id=?
         AND status IN ('pending','awaiting_verification')
         AND (expires_at IS NULL OR expires_at > ?)
         ORDER BY created_at DESC LIMIT 1`,
      )
      .get(communityId, now()) as InvoiceRow | undefined) ?? null
  )
}

/**
 * Admin menandai sudah membayar. Belum mengaktifkan apa pun —
 * superadmin yang memutuskan setelah mencocokkan mutasi.
 *
 * Nomor referensi tidak diterima dari admin: nomor itu sudah melekat
 * pada tagihan sejak dibuat.
 */
export function claimPayment(invoiceId: string, actorId: string): boolean {
  const at = now()
  const inv = getInvoice(invoiceId)
  if (!inv || inv.status !== 'pending' || (inv.expires_at !== null && inv.expires_at <= at))
    return false
  const result = db.prepare(
    "UPDATE invoices SET status='awaiting_verification', claimed_at=? " +
      "WHERE id=? AND status='pending' AND (expires_at IS NULL OR expires_at>?)",
  ).run(at, invoiceId, at)
  if (result.changes !== 1) return false
  audit(inv.community_id, actorId, 'billing.claim', inv.reference)
  return true
}

/**
 * Superadmin memverifikasi pembayaran → langganan aktif.
 * Masa aktif ditambahkan dari tanggal berakhir yang ada, bukan dari hari
 * ini, agar sisa hari tidak hangus saat membayar lebih awal.
 */
export function verifyPayment(
  invoiceId: string,
  actorId: string,
): { ok: boolean; paidUntil?: number } {
  const at = now()
  const settle = db.transaction((): { ok: boolean; paidUntil?: number } => {
    const inv = getInvoice(invoiceId)
    // Pembayaran hanya boleh disahkan setelah klaim, dan tidak setelah kedaluwarsa.
    if (
      !inv ||
      inv.status !== 'awaiting_verification' ||
      (inv.expires_at !== null && inv.expires_at <= at)
    )
      return { ok: false }

    const community = db
      .prepare('SELECT paid_until FROM communities WHERE id=?')
      .get(inv.community_id) as { paid_until: number | null } | undefined
    if (!community) return { ok: false }

    const changed = db.prepare(
      "UPDATE invoices SET status='paid', paid_at=?, verified_by=? " +
        "WHERE id=? AND status='awaiting_verification' " +
        "AND (expires_at IS NULL OR expires_at>?)",
    ).run(at, actorId, invoiceId, at)
    if (changed.changes !== 1) return { ok: false }

    const base = Math.max(at, community.paid_until ?? 0)
    const days = inv.plan === 'monthly' ? 30 : 365
    const paidUntil = base + days * DAY

    db.prepare(
      "UPDATE communities SET paid_until=?, plan='active', plan_name=?, subscription_status='active' WHERE id=?",
    ).run(paidUntil, inv.plan, inv.community_id)

    audit(inv.community_id, actorId, 'billing.verified', `${inv.plan} ${inv.amount}`)
    return { ok: true, paidUntil }
  })
  return settle()
}

/** Superadmin menolak klaim pembayaran. */
export function rejectPayment(
  invoiceId: string,
  actorId: string,
  note: string,
): boolean {
  const inv = getInvoice(invoiceId)
  if (!inv || inv.status !== 'awaiting_verification') return false
  db.prepare("UPDATE invoices SET status='pending', note=? WHERE id=?").run(
    note.trim(),
    invoiceId,
  )
  audit(inv.community_id, actorId, 'billing.rejected', note.trim())
  return true
}

/** Semua tagihan yang menunggu verifikasi superadmin. */
export function pendingVerifications(): (InvoiceRow & {
  community_name: string
  member_name: string
  member_email: string
})[] {
  return db
    .prepare(
      `SELECT i.*, c.name AS community_name, m.name AS member_name, m.email AS member_email
       FROM invoices i
       JOIN communities c ON c.id = i.community_id
       JOIN members m ON m.id = i.member_id
       WHERE i.status='awaiting_verification'
       ORDER BY i.claimed_at`,
    )
    .all() as (InvoiceRow & {
    community_name: string
    member_name: string
    member_email: string
  })[]
}
