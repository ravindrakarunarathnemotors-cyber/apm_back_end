// routes/cheque.routes.js   (NEW file)
// Finance > Cheque Register: every cheque a customer pays an invoice with, from the day it is received until the bank clears it (or returns it).
// Mount like invoice.routes.js (needs express.json()):   app.use("/cheques", require("./routes/cheque.routes"));
// No SQL to run: the tables cheque and cheque_event are created with the invoice tables (and here on the first request).
//
//   Statuses:   PENDING (in hand)  ->  DEPOSITED (given to the bank)  ->  CLEARED (the money is in the account)  |  RETURNED (bounced)      CANCELLED = the cheque was replaced / the payment voided before it went to the bank.
//   The invoice counts a cheque as paid when it is received (the vehicle can be handed over). A RETURNED / CANCELLED cheque voids that payment: the invoice becomes Unpaid / Partial again.
//   The bank account is credited only when the cheque is CLEARED (bank_account.routes.js: creditCheque). A return after clearing takes that credit back. A return charge is booked as a withdrawal.
//
//   GET    /cheques?status=&view=due|overdue&q=&bank=&from=&to=&page=&pageSize=   -> { rows, total, totalAmount }   (from / to = the date written on the cheque)
//   GET    /cheques/summary                                                      -> { PENDING: { n, v }, DEPOSITED, CLEARED, RETURNED, CANCELLED, due: { n, v }, clearedMonth, banks: [...] }
//   GET    /cheques/:id                                                          -> { cheque, events }
//   PUT    /cheques/:id            { chequeNo, bankName, chequeDate, drawerName, note }   (PENDING only)
//   POST   /cheques/:id/deposit    { accountId, date?, force? }     PENDING -> DEPOSITED   (before the date on the cheque only with force: true)
//   POST   /cheques/:id/undeposit                                  DEPOSITED -> PENDING   (wrong account / not given to the bank after all)
//   POST   /cheques/:id/clear      { date? }                        DEPOSITED -> CLEARED   (credits the account)
//   POST   /cheques/:id/return     { date?, reason, fee? }          DEPOSITED | CLEARED -> RETURNED   (voids the invoice payment, takes the credit back, books the return charge)
//   POST   /cheques/:id/cancel     { reason? }                      PENDING -> CANCELLED   (voids the invoice payment)
// Permission "cheque.manage" (menu_cheque_register.sql): everything except reading. Until that permission row exists everybody who can open the page may do it.
const express = require("express");
const router = express.Router();
function tryLoad(paths) {
  for (const q of paths) {
    try { return require(q); } catch (e) { if (e.code !== "MODULE_NOT_FOUND" || !String(e.message).includes(`'${q}'`)) throw e; }
  }
  return null;
}
const pool = tryLoad(["../config/db", "../db"]);
const authenticateToken = tryLoad(["../middleware/authMiddleware", "../middleware/authenticateToken"]);
if (!pool || !authenticateToken) throw new Error("cheque: the db / auth middleware path is wrong (check the two require lines at the top)");
const sibling = (names) => tryLoad(names.map((n) => `./${n}`));
const bankModule = () => sibling(["bank_account.routes", "bank_account"]);
const invoiceModule = () => sibling(["invoice.routes", "invoice"]);

const currentUserId = (req) => { const n = Number(req.user?.user_id ?? req.user?.id); return Number.isInteger(n) ? n : null; };
const toInt = (v) => { const n = Number(String(v ?? "").trim()); return Number.isInteger(n) ? n : NaN; };
const r2 = (n) => Math.round((Number(n) + Number.EPSILON) * 100) / 100;
const clean = (v) => { const s = String(v ?? "").trim(); return s === "" ? null : s; };
const isDay = (v) => /^\d{4}-\d{2}-\d{2}$/.test(String(v || ""));
const today = () => { const d = new Date(); return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`; };
const bad = (res, code, message) => res.status(code).json({ message });
const STATUSES = ["PENDING", "DEPOSITED", "CLEARED", "RETURNED", "CANCELLED"];
const RETURN_REASONS = ["Insufficient funds", "Signature differs", "Account closed", "Stale / out of date", "Payment stopped by the drawer", "Other"];

let ready = null;
const ensure = () => (ready ||= (async () => {
  await pool.query(`
    CREATE TABLE IF NOT EXISTS public.cheque (
      id                 serial PRIMARY KEY,
      payment_id         integer NOT NULL UNIQUE,
      invoice_id         integer NOT NULL,
      cheque_no          varchar(40) NOT NULL,
      bank_name          varchar(80) NOT NULL,
      cheque_date        date NOT NULL,
      amount             numeric(14,2) NOT NULL,
      drawer_name        varchar(120),
      status             varchar(12) NOT NULL DEFAULT 'PENDING',
      received_at        date NOT NULL DEFAULT CURRENT_DATE,
      deposit_account_id integer,
      deposited_at       date,
      cleared_at         date,
      returned_at        date,
      return_reason      varchar(200),
      return_fee         numeric(14,2),
      note               text,
      created_by         integer,
      created_at         timestamptz NOT NULL DEFAULT CURRENT_TIMESTAMP,
      updated_at         timestamptz NOT NULL DEFAULT CURRENT_TIMESTAMP
    )`);
  await pool.query("CREATE INDEX IF NOT EXISTS cheque_status_idx ON public.cheque (status, cheque_date)");
  await pool.query("CREATE INDEX IF NOT EXISTS cheque_invoice_idx ON public.cheque (invoice_id)");
  await pool.query(`
    CREATE TABLE IF NOT EXISTS public.cheque_event (
      id        bigserial PRIMARY KEY,
      cheque_id integer NOT NULL,
      at        timestamptz NOT NULL DEFAULT now(),
      user_id   integer,
      status    varchar(12) NOT NULL,
      note      text
    )`);
  await pool.query("CREATE INDEX IF NOT EXISTS cheque_event_idx ON public.cheque_event (cheque_id, at)");
})().catch((e) => { ready = null; throw e; }));

async function canManage(req) {
  try {
    const r = await pool.query(
      `SELECT EXISTS (SELECT 1 FROM admin_user u JOIN admin_role r ON r.id = u.role_id WHERE u.id = $1 AND COALESCE(r.status, 'active') = 'active' AND m.id::text = ANY (r.privileges::text[])) AS ok
         FROM admin_uimenudata m WHERE m.perm_key = 'cheque.manage' LIMIT 1`, [currentUserId(req)]);
    return r.rows.length ? r.rows[0].ok : true;
  } catch (e) { console.error("cheque permission:", e.code, e.message); return true; }
}
const guard = (fn) => async (req, res) => {
  try { await ensure(); return await fn(req, res); } catch (e) { console.error("cheque:", e.code, e.message); return bad(res, 500, "Server error"); }
};
const manage = (fn) => guard(async (req, res) => {
  if (!(await canManage(req))) return bad(res, 403, "You do not have permission to change cheques");
  return fn(req, res);
});

const SELECT = `
  SELECT c.id, c.payment_id AS "paymentId", c.invoice_id AS "invoiceId", c.cheque_no AS "chequeNo", c.bank_name AS "bankName", to_char(c.cheque_date, 'YYYY-MM-DD') AS "chequeDate",
         c.amount::float AS amount, c.drawer_name AS "drawerName", c.status, to_char(c.received_at, 'YYYY-MM-DD') AS "receivedAt",
         c.deposit_account_id AS "accountId", a.bank_name AS "accountName", to_char(c.deposited_at, 'YYYY-MM-DD') AS "depositedAt", to_char(c.cleared_at, 'YYYY-MM-DD') AS "clearedAt",
         to_char(c.returned_at, 'YYYY-MM-DD') AS "returnedAt", c.return_reason AS "returnReason", c.return_fee::float AS "returnFee", c.note,
         (c.cheque_date - CURRENT_DATE)::int AS "daysToDue",
         i.invoice_no AS "invoiceNo", COALESCE(j.job_no, cj.job_no) AS "jobNo", COALESCE(j.reg_no, i.sale_reg_no) AS "regNo", COALESCE(cu.customer_name, i.sale_customer_name) AS "customerName"
    FROM public.cheque c
    LEFT JOIN invoice i ON i.id = c.invoice_id
    LEFT JOIN job j ON j.id = i.job_id
    LEFT JOIN job cj ON cj.id = i.cancelled_job_id
    LEFT JOIN customer cu ON cu.id = j.customer_id
    LEFT JOIN bank_account a ON a.id = c.deposit_account_id`;

// ---------- list ----------
router.get("/", authenticateToken, guard(async (req, res) => {
  const status = STATUSES.includes(String(req.query.status || "")) ? String(req.query.status) : null;
  const view = ["due", "overdue"].includes(req.query.view) ? req.query.view : null;
  const q = clean(req.query.q)?.slice(0, 80) || null;
  const bank = clean(req.query.bank)?.slice(0, 80) || null;
  const from = isDay(req.query.from) ? req.query.from : null, to = isDay(req.query.to) ? req.query.to : null;
  const pageSize = Math.min(100, Math.max(5, toInt(req.query.pageSize) || 20));
  const page = Math.max(1, toInt(req.query.page) || 1);
  const where = `WHERE ($1::text IS NULL OR c.status = $1)
      AND ($2::text IS NULL OR ($2 = 'due' AND c.status = 'PENDING' AND c.cheque_date <= CURRENT_DATE) OR ($2 = 'overdue' AND c.status = 'PENDING' AND c.cheque_date < CURRENT_DATE - 7))
      AND ($3::text IS NULL OR c.cheque_no ILIKE '%' || $3 || '%' OR i.invoice_no ILIKE '%' || $3 || '%' OR c.drawer_name ILIKE '%' || $3 || '%' OR COALESCE(cu.customer_name, i.sale_customer_name) ILIKE '%' || $3 || '%' OR COALESCE(j.job_no, cj.job_no) ILIKE '%' || $3 || '%' OR COALESCE(j.reg_no, i.sale_reg_no) ILIKE '%' || $3 || '%')
      AND ($4::text IS NULL OR lower(c.bank_name) = lower($4))
      AND ($5::date IS NULL OR c.cheque_date >= $5::date) AND ($6::date IS NULL OR c.cheque_date <= $6::date)`;
  const [rows, count] = await Promise.all([
    pool.query(`${SELECT} ${where} ORDER BY CASE WHEN c.status IN ('PENDING', 'DEPOSITED') THEN 0 ELSE 1 END, CASE WHEN c.status IN ('PENDING', 'DEPOSITED') THEN c.cheque_date END ASC, c.id DESC LIMIT $7 OFFSET $8`,
      [status, view, q, bank, from, to, pageSize, (page - 1) * pageSize]),
    pool.query(`SELECT COUNT(*)::int AS n, COALESCE(SUM(c.amount), 0)::float AS v FROM public.cheque c LEFT JOIN invoice i ON i.id = c.invoice_id LEFT JOIN job j ON j.id = i.job_id LEFT JOIN job cj ON cj.id = i.cancelled_job_id LEFT JOIN customer cu ON cu.id = j.customer_id ${where}`,
      [status, view, q, bank, from, to]),
  ]);
  res.json({ rows: rows.rows, total: count.rows[0].n, totalAmount: count.rows[0].v, page, pageSize });
}));

router.get("/summary", authenticateToken, guard(async (req, res) => {
  const r = await pool.query("SELECT status, COUNT(*)::int AS n, COALESCE(SUM(amount), 0)::float AS v FROM public.cheque GROUP BY status");
  const out = {};
  STATUSES.forEach((s) => { out[s] = { n: 0, v: 0 }; });
  r.rows.forEach((x) => { out[x.status] = { n: x.n, v: x.v }; });
  const due = (await pool.query("SELECT COUNT(*)::int AS n, COALESCE(SUM(amount), 0)::float AS v FROM public.cheque WHERE status = 'PENDING' AND cheque_date <= CURRENT_DATE")).rows[0];
  const week = (await pool.query("SELECT COUNT(*)::int AS n, COALESCE(SUM(amount), 0)::float AS v FROM public.cheque WHERE status = 'PENDING' AND cheque_date > CURRENT_DATE AND cheque_date <= CURRENT_DATE + 7")).rows[0];
  const month = (await pool.query("SELECT COUNT(*)::int AS n, COALESCE(SUM(amount), 0)::float AS v FROM public.cheque WHERE status = 'CLEARED' AND date_trunc('month', cleared_at) = date_trunc('month', CURRENT_DATE)")).rows[0];
  const banks = (await pool.query("SELECT DISTINCT bank_name AS name FROM public.cheque ORDER BY 1")).rows.map((x) => x.name);
  res.json({ ...out, due, week, clearedMonth: month, banks, reasons: RETURN_REASONS });
}));

router.get("/:id", authenticateToken, guard(async (req, res) => {
  const id = toInt(req.params.id);
  if (!Number.isInteger(id)) return bad(res, 400, "Invalid cheque");
  const cheque = (await pool.query(`${SELECT} WHERE c.id = $1`, [id])).rows[0];
  if (!cheque) return bad(res, 404, "Cheque not found");
  const events = (await pool.query(
    `SELECT e.id, e.at, e.status, e.note, trim(concat(u.first_name, ' ', u.last_name)) AS "byName" FROM public.cheque_event e LEFT JOIN admin_user u ON u.id = e.user_id WHERE e.cheque_id = $1 ORDER BY e.at, e.id`, [id])).rows;
  res.json({ cheque, events });
}));

// ---------- changes ----------
async function inTx(fn) {
  const c = await pool.connect();
  try {
    await c.query("BEGIN");
    const out = await fn(c);
    if (out && out.error) { await c.query("ROLLBACK"); return out; }
    await c.query("COMMIT");
    return out || {};
  } catch (e) { await c.query("ROLLBACK").catch(() => {}); throw e; } finally { c.release(); }
}
const lockCheque = async (c, id) => (await c.query("SELECT * FROM public.cheque WHERE id = $1 FOR UPDATE", [id])).rows[0] || null;
const event = (c, id, uid, status, note) => c.query("INSERT INTO public.cheque_event (cheque_id, user_id, status, note) VALUES ($1, $2, $3, $4)", [id, uid, status, note || null]);
const setStatus = (c, id, status, sets = "", params = []) => c.query(`UPDATE public.cheque SET status = $1, updated_at = CURRENT_TIMESTAMP${sets} WHERE id = $2`, [status, id, ...params]);
const money = (n) => Number(n || 0).toLocaleString("en-LK", { minimumFractionDigits: 2, maximumFractionDigits: 2 });

// the payment on the invoice is voided (the cheque will not bring the money): the invoice goes back to Unpaid / Partial
async function voidInvoicePayment(c, ch, uid, action, summary) {
  await c.query("UPDATE invoice_payment SET voided_at = CURRENT_TIMESTAMP, voided_by = $2 WHERE id = $1 AND voided_at IS NULL", [ch.payment_id, uid]);
  const inv = invoiceModule();
  if (inv && inv.recalc) await inv.recalc(c, ch.invoice_id);
  try {
    await c.query("SAVEPOINT chq_aud");
    await c.query("INSERT INTO invoice_audit (invoice_id, user_id, action, summary, details) VALUES ($1, $2, $3, $4, $5::jsonb)", [ch.invoice_id, uid, action, String(summary).slice(0, 500), JSON.stringify({ chequeId: ch.id, chequeNo: ch.cheque_no, amount: Number(ch.amount) })]);
    await c.query("RELEASE SAVEPOINT chq_aud");
  } catch (e) { try { await c.query("ROLLBACK TO SAVEPOINT chq_aud"); } catch (_) { /* ignore */ } }
}

router.put("/:id", authenticateToken, manage(async (req, res) => {
  const id = toInt(req.params.id), b = req.body || {};
  if (!Number.isInteger(id)) return bad(res, 400, "Invalid cheque");
  const chequeNo = clean(b.chequeNo)?.slice(0, 40), bankName = clean(b.bankName)?.slice(0, 80), drawer = clean(b.drawerName)?.slice(0, 120), note = clean(b.note)?.slice(0, 500);
  if (!chequeNo) return bad(res, 400, "Enter the cheque number");
  if (!bankName) return bad(res, 400, "Enter the bank of the cheque");
  if (!isDay(b.chequeDate)) return bad(res, 400, "Enter the date on the cheque");
  const out = await inTx(async (c) => {
    const ch = await lockCheque(c, id);
    if (!ch) return { error: "Cheque not found", status: 404 };
    if (ch.status !== "PENDING") return { error: "Only a cheque that is still in hand can be edited", status: 409 };
    const dup = await c.query("SELECT 1 FROM public.cheque WHERE id <> $1 AND lower(cheque_no) = lower($2) AND lower(bank_name) = lower($3) AND status IN ('PENDING','DEPOSITED','CLEARED')", [id, chequeNo, bankName]);
    if (dup.rowCount) return { error: "A cheque with this number and bank is already in the register", status: 409 };
    await c.query("UPDATE public.cheque SET cheque_no = $2, bank_name = $3, cheque_date = $4::date, drawer_name = $5, note = $6, updated_at = CURRENT_TIMESTAMP WHERE id = $1", [id, chequeNo, bankName, b.chequeDate, drawer, note]);
    await c.query("UPDATE invoice_payment SET reference = $2 WHERE id = $1", [ch.payment_id, chequeNo]);
    await event(c, id, currentUserId(req), "PENDING", "Details edited");
    return {};
  });
  if (out.error) return bad(res, out.status || 400, out.error);
  res.json({ ok: true });
}));

router.post("/:id/deposit", authenticateToken, manage(async (req, res) => {
  const id = toInt(req.params.id), b = req.body || {};
  const accountId = toInt(b.accountId);
  if (!Number.isInteger(id)) return bad(res, 400, "Invalid cheque");
  if (!Number.isInteger(accountId)) return bad(res, 400, "Select the bank account the cheque is deposited to");
  const date = isDay(b.date) ? b.date : today();
  const out = await inTx(async (c) => {
    const ch = await lockCheque(c, id);
    if (!ch) return { error: "Cheque not found", status: 404 };
    if (ch.status !== "PENDING") return { error: "This cheque is not in hand any more", status: 409 };
    const acc = (await c.query("SELECT id, kind, is_active AS \"isActive\", bank_name AS name FROM bank_account WHERE id = $1", [accountId])).rows[0];
    if (!acc || acc.kind !== "BANK") return { error: "Select a bank account", status: 400 };
    if (!acc.isActive) return { error: "This bank account is inactive", status: 409 };
    const written = String(ch.cheque_date.toISOString ? `${ch.cheque_date.getFullYear()}-${String(ch.cheque_date.getMonth() + 1).padStart(2, "0")}-${String(ch.cheque_date.getDate()).padStart(2, "0")}` : ch.cheque_date);
    if (date < written && b.force !== true) return { error: `The date on this cheque is ${written}. It cannot be deposited before that date.`, status: 409, code: "EARLY" };
    await setStatus(c, id, "DEPOSITED", ", deposit_account_id = $3, deposited_at = $4::date", [accountId, date]);
    await event(c, id, currentUserId(req), "DEPOSITED", `Deposited to ${acc.name} on ${date}`);
    return {};
  });
  if (out.error) return res.status(out.status || 400).json({ message: out.error, code: out.code });
  res.json({ ok: true });
}));

router.post("/:id/undeposit", authenticateToken, manage(async (req, res) => {
  const id = toInt(req.params.id);
  if (!Number.isInteger(id)) return bad(res, 400, "Invalid cheque");
  const out = await inTx(async (c) => {
    const ch = await lockCheque(c, id);
    if (!ch) return { error: "Cheque not found", status: 404 };
    if (ch.status !== "DEPOSITED") return { error: "Only a deposited cheque can go back to in hand", status: 409 };
    await setStatus(c, id, "PENDING", ", deposit_account_id = NULL, deposited_at = NULL");
    await event(c, id, currentUserId(req), "PENDING", "Moved back to in hand");
    return {};
  });
  if (out.error) return bad(res, out.status || 400, out.error);
  res.json({ ok: true });
}));

router.post("/:id/clear", authenticateToken, manage(async (req, res) => {
  const id = toInt(req.params.id);
  if (!Number.isInteger(id)) return bad(res, 400, "Invalid cheque");
  const date = isDay(req.body?.date) ? req.body.date : today();
  const out = await inTx(async (c) => {
    const ch = await lockCheque(c, id);
    if (!ch) return { error: "Cheque not found", status: 404 };
    if (ch.status !== "DEPOSITED") return { error: "Only a deposited cheque can be cleared", status: 409 };
    const bank = bankModule();
    if (!bank || !bank.creditCheque) return { error: "bank_account.routes.js is missing (the account cannot be credited)", status: 500 };
    await bank.creditCheque(c, { accountId: ch.deposit_account_id, amount: Number(ch.amount), date, title: `Cheque cleared (${ch.cheque_no})`, note: [ch.bank_name, ch.drawer_name].filter(Boolean).join(" - "), paymentId: ch.payment_id, userId: currentUserId(req) });
    await setStatus(c, id, "CLEARED", ", cleared_at = $3::date", [date]);
    await event(c, id, currentUserId(req), "CLEARED", `Cleared on ${date}: Rs. ${money(ch.amount)} credited to the account`);
    return {};
  });
  if (out.error) return bad(res, out.status || 400, out.error);
  res.json({ ok: true });
}));

router.post("/:id/return", authenticateToken, manage(async (req, res) => {
  const id = toInt(req.params.id), b = req.body || {};
  if (!Number.isInteger(id)) return bad(res, 400, "Invalid cheque");
  const date = isDay(b.date) ? b.date : today();
  const reason = clean(b.reason)?.slice(0, 200);
  if (!reason) return bad(res, 400, "Select the reason the cheque came back");
  let fee = 0;
  if (b.fee !== undefined && b.fee !== null && String(b.fee).trim() !== "") {
    fee = r2(Number(String(b.fee).replace(/,/g, "")));
    if (!Number.isFinite(fee) || fee < 0) return bad(res, 400, "Enter the return charge as a number");
  }
  const out = await inTx(async (c) => {
    const ch = await lockCheque(c, id);
    if (!ch) return { error: "Cheque not found", status: 404 };
    if (!["DEPOSITED", "CLEARED"].includes(ch.status)) return { error: "Only a cheque that is with the bank can be returned", status: 409 };
    const bank = bankModule();
    if (ch.status === "CLEARED" && bank && bank.voidPayment) await bank.voidPayment(c, ch.payment_id);          // the credit leaves the account
    if (fee > 0 && bank && bank.chargeFee && ch.deposit_account_id) await bank.chargeFee(c, { accountId: ch.deposit_account_id, amount: fee, date, title: `Cheque return charge (${ch.cheque_no})`, note: reason, userId: currentUserId(req) });
    await setStatus(c, id, "RETURNED", ", returned_at = $3::date, return_reason = $4, return_fee = $5", [date, reason, fee || null]);
    await voidInvoicePayment(c, ch, currentUserId(req), "CHEQUE_RETURN", `Cheque ${ch.cheque_no} (${ch.bank_name}) returned: ${reason}. Payment of Rs. ${money(ch.amount)} voided`);
    await event(c, id, currentUserId(req), "RETURNED", `Returned on ${date}: ${reason}${fee > 0 ? `. Return charge Rs. ${money(fee)}` : ""}`);
    return {};
  });
  if (out.error) return bad(res, out.status || 400, out.error);
  res.json({ ok: true });
}));

router.post("/:id/cancel", authenticateToken, manage(async (req, res) => {
  const id = toInt(req.params.id);
  if (!Number.isInteger(id)) return bad(res, 400, "Invalid cheque");
  const reason = clean(req.body?.reason)?.slice(0, 200);
  const out = await inTx(async (c) => {
    const ch = await lockCheque(c, id);
    if (!ch) return { error: "Cheque not found", status: 404 };
    if (ch.status !== "PENDING") return { error: "Only a cheque that is still in hand can be cancelled", status: 409 };
    await setStatus(c, id, "CANCELLED");
    await voidInvoicePayment(c, ch, currentUserId(req), "CHEQUE_CANCEL", `Cheque ${ch.cheque_no} (${ch.bank_name}) cancelled${reason ? `: ${reason}` : ""}. Payment of Rs. ${money(ch.amount)} voided`);
    await event(c, id, currentUserId(req), "CANCELLED", reason || "Cancelled");
    return {};
  });
  if (out.error) return bad(res, out.status || 400, out.error);
  res.json({ ok: true });
}));

module.exports = router;