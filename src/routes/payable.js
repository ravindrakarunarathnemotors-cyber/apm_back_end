// routes/payable.routes.js   (NEW file)
// Finance > Supplier Payables: what the garage owes its suppliers (bills on credit), the payments made against them (cash / bank transfer / cheque) and the cheques given to suppliers.
// Mount (needs express.json(); a path different from the page route /payables):   app.use("/payables-api", require("./routes/payable.routes"));
// No SQL to run for the tables (supplier_bill, supplier_payment, supplier_cheque are created on the first request). Run menu_payables.sql once for the menu + permission.
// Uses the existing tables supplier (Inventory > Purchasing) and goods_receipt (GRN). A bill can be linked to a GRN, or typed by hand.
//
//   Bill status: UNPAID / PARTIAL / PAID (from the payments), OVERDUE = the due date has passed and something is still owed.
//   A cheque given to a supplier counts as paid on the day it is written. The bank account goes down only when the cheque CLEARS. A cancelled cheque makes the bill owe that money again.
//
//   GET    /payables-api/summary                                  -> { outstanding, overdue: {n,v}, week: {n,v}, paidMonth, cheques: { ISSUED: {n,v}, CLEARED, CANCELLED, due: {n,v} } }
//   GET    /payables-api/suppliers?q=                             -> [{ id, name, phone, paymentTerms, bills, outstanding, overdue }]
//   GET    /payables-api/grns?supplier=                           -> GRNs that have no bill yet (to prefill a bill)
//   GET    /payables-api/bills?view=open|overdue|paid|all&supplier=&q=&from=&to=&page=&pageSize=   (from / to = due date)  -> { rows, total, totalBalance }
//   GET    /payables-api/bills/:id                                -> { bill, payments }
//   POST   /payables-api/bills        { supplierId, grnId?, invoiceNo?, billDate, dueDate?, amount, note?, billUrl? }
//   PUT    /payables-api/bills/:id    same body (the amount cannot go below what is paid)
//   DELETE /payables-api/bills/:id    only a bill without payments
//   POST   /payables-api/bills/:id/pay  { amount, method: CASH|BANK_TRANSFER|CHEQUE, date?, accountId, reference?, chequeNo?, chequeDate? }
//   POST   /payables-api/bills/:id/credit { creditNo?, date?, amount, reason?, returnId? }   a credit note from the supplier: the bill owes less
//   DELETE /payables-api/credit-notes/:id                         take a credit note back
//   GET    /payables-api/returns?supplier=                        credited supplier returns (Inventory) that are not applied to a bill yet
//   DELETE /payables-api/payments/:id                             void a payment (money back to the account; a cheque that is still with the supplier is cancelled)
//   GET    /payables-api/cheques?status=ISSUED|CLEARED|CANCELLED&q=&page=&pageSize=   -> { rows, total, totalAmount }
//   POST   /payables-api/cheques/:id/clear   { date? }            ISSUED -> CLEARED (the account goes down)
//   POST   /payables-api/cheques/:id/cancel  { reason? }          ISSUED -> CANCELLED (the bill owes the money again)
// Permission "payable.manage" (menu_payables.sql). Until that row exists everybody who can open the page may do it.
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
if (!pool || !authenticateToken) throw new Error("payable: the db / auth middleware path is wrong (check the two require lines at the top)");
const bankModule = () => tryLoad(["./bank_account.routes", "./bank_account"]);

const currentUserId = (req) => { const n = Number(req.user?.user_id ?? req.user?.id); return Number.isInteger(n) ? n : null; };
const toInt = (v) => { const t = String(v ?? "").trim(); const n = Number(t); return t !== "" && Number.isInteger(n) ? n : NaN; };
const r2 = (n) => Math.round((Number(n) + Number.EPSILON) * 100) / 100;
const money = (v) => { const n = Number(String(v ?? "").replace(/,/g, "").trim()); return Number.isFinite(n) ? r2(n) : NaN; };
const clean = (v) => { const s = String(v ?? "").trim(); return s === "" ? null : s; };
const isDay = (v) => /^\d{4}-\d{2}-\d{2}$/.test(String(v || ""));
const pad = (n) => String(n).padStart(2, "0");
const ymd = (d) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
const today = () => ymd(new Date());
const addDays = (day, n) => { const d = new Date(`${day}T00:00:00`); d.setDate(d.getDate() + n); return ymd(d); };
const bad = (res, code, message) => res.status(code).json({ message });
const METHODS = ["CASH", "BANK_TRANSFER", "CHEQUE"];

let ready = null, hasGrn = false, hasReturn = false;
const ensure = () => (ready ||= (async () => {
  if (!(await pool.query("SELECT to_regclass('public.supplier') AS t")).rows[0].t) throw new Error("the supplier table does not exist (Inventory > Purchasing creates it)");
  hasGrn = !!(await pool.query("SELECT to_regclass('public.goods_receipt') AS t")).rows[0].t;
  const bank = bankModule();
  if (bank?.ensure) await bank.ensure();
  await pool.query(`
    CREATE TABLE IF NOT EXISTS supplier_bill (
      id          SERIAL PRIMARY KEY,
      supplier_id INTEGER NOT NULL REFERENCES supplier (id),
      grn_id      INTEGER,
      invoice_no  VARCHAR(60),
      bill_date   DATE NOT NULL DEFAULT CURRENT_DATE,
      due_date    DATE,
      amount      NUMERIC(16,2) NOT NULL CHECK (amount > 0),
      note        TEXT,
      bill_url    TEXT,
      created_by  INTEGER,
      created_at  TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
      updated_at  TIMESTAMP,
      voided_at   TIMESTAMP,
      voided_by   INTEGER
    )`);
  await pool.query("CREATE INDEX IF NOT EXISTS supplier_bill_sup_idx ON supplier_bill (supplier_id, due_date)");
  await pool.query(`
    CREATE TABLE IF NOT EXISTS supplier_payment (
      id         SERIAL PRIMARY KEY,
      bill_id    INTEGER NOT NULL REFERENCES supplier_bill (id),
      amount     NUMERIC(16,2) NOT NULL CHECK (amount > 0),
      method     VARCHAR(16) NOT NULL,            -- CASH / BANK_TRANSFER / CHEQUE
      paid_at    DATE NOT NULL DEFAULT CURRENT_DATE,
      account_id INTEGER,
      reference  VARCHAR(80),
      created_by INTEGER,
      created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
      voided_at  TIMESTAMP,
      voided_by  INTEGER
    )`);
  await pool.query("CREATE INDEX IF NOT EXISTS supplier_payment_bill_idx ON supplier_payment (bill_id)");
  await pool.query(`
    CREATE TABLE IF NOT EXISTS supplier_cheque (
      id          SERIAL PRIMARY KEY,
      payment_id  INTEGER NOT NULL,
      bill_id     INTEGER NOT NULL,
      supplier_id INTEGER NOT NULL,
      account_id  INTEGER NOT NULL,                -- our bank account the cheque is drawn on
      cheque_no   VARCHAR(30) NOT NULL,
      cheque_date DATE NOT NULL,
      amount      NUMERIC(16,2) NOT NULL CHECK (amount > 0),
      status      VARCHAR(10) NOT NULL DEFAULT 'ISSUED',     -- ISSUED / CLEARED / CANCELLED
      cleared_at  DATE,
      reason      VARCHAR(300),
      created_by  INTEGER,
      created_at  TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP
    )`);
  await pool.query(`
    CREATE TABLE IF NOT EXISTS supplier_credit_note (
      id          SERIAL PRIMARY KEY,
      supplier_id INTEGER NOT NULL,
      bill_id     INTEGER NOT NULL REFERENCES supplier_bill (id),
      credit_no   VARCHAR(60),
      credit_date DATE NOT NULL DEFAULT CURRENT_DATE,
      amount      NUMERIC(16,2) NOT NULL CHECK (amount > 0),
      reason      VARCHAR(300),
      return_id   INTEGER,                         -- the supplier_return (Inventory) this credit note came from
      created_by  INTEGER,
      created_at  TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
      voided_at   TIMESTAMP,
      voided_by   INTEGER
    )`);
  await pool.query("CREATE INDEX IF NOT EXISTS supplier_credit_bill_idx ON supplier_credit_note (bill_id)");
  hasReturn = !!(await pool.query("SELECT to_regclass('public.supplier_return') AS t")).rows[0].t;
  await pool.query("CREATE INDEX IF NOT EXISTS supplier_cheque_st_idx ON supplier_cheque (status, cheque_date)");
})().catch((e) => { ready = null; throw e; }));

// permission "payable.manage": a missing permission row allows everybody
async function canManage(req) {
  try {
    const r = await pool.query(
      `SELECT EXISTS (SELECT 1 FROM admin_user u JOIN admin_role r ON r.id = u.role_id WHERE u.id = $1 AND COALESCE(r.status, 'active') = 'active' AND m.id::text = ANY (r.privileges::text[])) AS ok
         FROM admin_uimenudata m WHERE m.perm_key = 'payable.manage' LIMIT 1`, [currentUserId(req)]);
    return r.rows.length ? r.rows[0].ok : true;
  } catch (e) { console.error("payable permission:", e.code, e.message); return true; }
}
const guard = (fn) => async (req, res) => {
  try { await ensure(); return await fn(req, res); }
  catch (e) { console.error("payable:", e.code, e.message); return bad(res, 500, "Server error"); }
};
const manage = (fn) => guard(async (req, res) => {
  if (!(await canManage(req))) return bad(res, 403, "You do not have permission to change supplier payables");
  return fn(req, res);
});
async function inTx(fn) {
  const c = await pool.connect();
  try { await c.query("BEGIN"); const out = await fn(c); if (out && out.error) { await c.query("ROLLBACK"); return out; } await c.query("COMMIT"); return out || {}; }
  catch (e) { await c.query("ROLLBACK").catch(() => {}); throw e; } finally { c.release(); }
}

// every live bill with what is paid and what is still owed
const billsCte = () => `
  WITH b AS (
    SELECT bl.id, bl.supplier_id AS "supplierId", s.name AS "supplierName", bl.grn_id AS "grnId", ${hasGrn ? "g.grn_no" : "NULL::text"} AS "grnNo", bl.invoice_no AS "invoiceNo",
           to_char(bl.bill_date, 'YYYY-MM-DD') AS "billDate", to_char(bl.due_date, 'YYYY-MM-DD') AS "dueDate", bl.due_date, bl.amount::float AS amount, pd.paid::float AS paid, cn.credited::float AS credited,
           (bl.amount - pd.paid - cn.credited)::float AS balance, (bl.amount - pd.paid - cn.credited) AS bal_n, (bl.due_date - CURRENT_DATE)::int AS "daysToDue", bl.note, bl.bill_url AS "billUrl", bl.created_at
      FROM supplier_bill bl JOIN supplier s ON s.id = bl.supplier_id ${hasGrn ? "LEFT JOIN goods_receipt g ON g.id = bl.grn_id" : ""}
      CROSS JOIN LATERAL (SELECT COALESCE(SUM(p.amount), 0) AS paid FROM supplier_payment p WHERE p.bill_id = bl.id AND p.voided_at IS NULL) pd
      CROSS JOIN LATERAL (SELECT COALESCE(SUM(k.amount), 0) AS credited FROM supplier_credit_note k WHERE k.bill_id = bl.id AND k.voided_at IS NULL) cn
     WHERE bl.voided_at IS NULL)`;
const BILL_OUT = `id, "supplierId", "supplierName", "grnId", "grnNo", "invoiceNo", "billDate", "dueDate", amount, paid, credited, balance, "daysToDue", note, "billUrl",
  CASE WHEN bal_n <= 0.004 THEN 'PAID' WHEN due_date IS NOT NULL AND due_date < CURRENT_DATE THEN 'OVERDUE' WHEN paid + credited > 0 THEN 'PARTIAL' ELSE 'UNPAID' END AS status`;
const OPEN = "bal_n > 0.004";

// ---------- summary ----------
router.get("/summary", authenticateToken, guard(async (req, res) => {
  const t = today();
  const bills = (await pool.query(
    `${billsCte()} SELECT COALESCE(SUM(CASE WHEN ${OPEN} THEN bal_n END), 0)::float AS outstanding,
        COUNT(*) FILTER (WHERE ${OPEN} AND due_date < CURRENT_DATE)::int AS od_n, COALESCE(SUM(CASE WHEN ${OPEN} AND due_date < CURRENT_DATE THEN bal_n END), 0)::float AS od_v,
        COUNT(*) FILTER (WHERE ${OPEN} AND due_date BETWEEN CURRENT_DATE AND CURRENT_DATE + 7)::int AS wk_n, COALESCE(SUM(CASE WHEN ${OPEN} AND due_date BETWEEN CURRENT_DATE AND CURRENT_DATE + 7 THEN bal_n END), 0)::float AS wk_v,
        COUNT(*) FILTER (WHERE ${OPEN})::int AS open_n
       FROM b`)).rows[0];
  const paidMonth = (await pool.query(
    "SELECT COALESCE(SUM(amount), 0)::float AS s FROM supplier_payment WHERE voided_at IS NULL AND paid_at >= date_trunc('month', $1::date) AND paid_at < date_trunc('month', $1::date) + interval '1 month'", [t])).rows[0].s;
  const ch = (await pool.query("SELECT status, COUNT(*)::int AS n, COALESCE(SUM(amount), 0)::float AS v FROM supplier_cheque GROUP BY status")).rows;
  const cheques = { ISSUED: { n: 0, v: 0 }, CLEARED: { n: 0, v: 0 }, CANCELLED: { n: 0, v: 0 } };
  ch.forEach((x) => { cheques[x.status] = { n: x.n, v: x.v }; });
  const due = (await pool.query("SELECT COUNT(*)::int AS n, COALESCE(SUM(amount), 0)::float AS v FROM supplier_cheque WHERE status = 'ISSUED' AND cheque_date <= CURRENT_DATE + 3")).rows[0];
  res.json({ outstanding: r2(bills.outstanding), openBills: bills.open_n, overdue: { n: bills.od_n, v: r2(bills.od_v) }, week: { n: bills.wk_n, v: r2(bills.wk_v) }, paidMonth: r2(paidMonth), cheques: { ...cheques, soon: due } });
}));

// ---------- suppliers / grns ----------
router.get("/suppliers", authenticateToken, guard(async (req, res) => {
  const q = clean(req.query.q);
  const r = await pool.query(
    `SELECT s.id, s.name, s.phone, s.payment_terms AS "paymentTerms", COALESCE(x.n, 0)::int AS bills, COALESCE(x.o, 0)::float AS outstanding, COALESCE(x.od, 0)::float AS overdue
       FROM supplier s
       LEFT JOIN (SELECT supplier_id, COUNT(*) FILTER (WHERE bal > 0.004) AS n, SUM(GREATEST(bal, 0)) AS o, SUM(CASE WHEN bal > 0.004 AND due < CURRENT_DATE THEN bal ELSE 0 END) AS od
                    FROM (SELECT bl.supplier_id, bl.due_date AS due, bl.amount - COALESCE((SELECT SUM(p.amount) FROM supplier_payment p WHERE p.bill_id = bl.id AND p.voided_at IS NULL), 0) - COALESCE((SELECT SUM(k.amount) FROM supplier_credit_note k WHERE k.bill_id = bl.id AND k.voided_at IS NULL), 0) AS bal
                            FROM supplier_bill bl WHERE bl.voided_at IS NULL) t GROUP BY supplier_id) x ON x.supplier_id = s.id
      WHERE COALESCE(s.is_active, true) AND ($1::text IS NULL OR s.name ILIKE '%' || $1 || '%')
      ORDER BY COALESCE(x.o, 0) DESC, s.name`, [q]);
  res.json(r.rows);
}));
router.get("/grns", authenticateToken, guard(async (req, res) => {
  if (!hasGrn) return res.json([]);
  const sup = toInt(req.query.supplier);
  const r = await pool.query(
    `SELECT g.id, g.grn_no AS "grnNo", g.supplier_id AS "supplierId", g.supplier_invoice_no AS "invoiceNo", to_char(g.supplier_invoice_date, 'YYYY-MM-DD') AS "invoiceDate",
            g.invoice_amount::float AS amount, to_char(g.created_at, 'YYYY-MM-DD') AS "receivedOn"
       FROM goods_receipt g
      WHERE NOT EXISTS (SELECT 1 FROM supplier_bill b WHERE b.grn_id = g.id AND b.voided_at IS NULL) AND ($1::int IS NULL OR g.supplier_id = $1)
      ORDER BY g.id DESC LIMIT 100`, [Number.isInteger(sup) ? sup : null]);
  res.json(r.rows);
}));

// ---------- bills ----------
router.get("/bills", authenticateToken, guard(async (req, res) => {
  const view = String(req.query.view || "open");
  const w = [], v = [];
  if (view === "open") w.push(OPEN); else if (view === "overdue") w.push(`${OPEN} AND due_date < CURRENT_DATE`); else if (view === "paid") w.push("bal_n <= 0.004");
  const sup = toInt(req.query.supplier); if (Number.isInteger(sup)) { v.push(sup); w.push(`"supplierId" = $${v.length}`); }
  const text = clean(req.query.q); if (text) { v.push(text); w.push(`("invoiceNo" ILIKE '%' || $${v.length} || '%' OR "supplierName" ILIKE '%' || $${v.length} || '%' OR "grnNo" ILIKE '%' || $${v.length} || '%')`); }
  if (isDay(req.query.from)) { v.push(req.query.from); w.push(`due_date >= $${v.length}::date`); }
  if (isDay(req.query.to)) { v.push(req.query.to); w.push(`due_date <= $${v.length}::date`); }
  const where = w.length ? `WHERE ${w.join(" AND ")}` : "";
  const pageSize = Math.min(Math.max(toInt(req.query.pageSize) || 20, 1), 100);
  const page = Math.max(toInt(req.query.page) || 1, 1);
  const rows = (await pool.query(`${billsCte()} SELECT ${BILL_OUT}, COUNT(*) OVER ()::int AS total FROM b ${where} ORDER BY (bal_n <= 0.004), due_date NULLS LAST, id DESC LIMIT ${pageSize} OFFSET ${(page - 1) * pageSize}`, v)).rows;
  const tot = (await pool.query(`${billsCte()} SELECT COALESCE(SUM(bal_n), 0)::float AS s FROM b ${where}`, v)).rows[0].s;
  res.json({ rows: rows.map(({ total, ...x }) => x), total: rows[0]?.total || 0, totalBalance: r2(tot), page, pageSize });
}));
async function loadBill(db, id) {
  return (await db.query(`${billsCte()} SELECT ${BILL_OUT} FROM b WHERE id = $1`, [id])).rows[0] || null;
}
router.get("/bills/:id", authenticateToken, guard(async (req, res) => {
  const id = toInt(req.params.id);
  if (!Number.isInteger(id)) return bad(res, 400, "Invalid bill");
  const bill = await loadBill(pool, id);
  if (!bill) return bad(res, 404, "Bill not found");
  const payments = (await pool.query(
    `SELECT p.id, p.amount::float AS amount, p.method, to_char(p.paid_at, 'YYYY-MM-DD') AS date, p.reference, p.account_id AS "accountId", a.bank_name AS "accountName", p.voided_at AS "voidedAt",
            c.id AS "chequeId", c.cheque_no AS "chequeNo", to_char(c.cheque_date, 'YYYY-MM-DD') AS "chequeDate", c.status AS "chequeStatus"
       FROM supplier_payment p LEFT JOIN bank_account a ON a.id = p.account_id LEFT JOIN supplier_cheque c ON c.payment_id = p.id
      WHERE p.bill_id = $1 ORDER BY p.id DESC`, [id])).rows;
  const credits = (await pool.query(
    `SELECT k.id, k.credit_no AS "creditNo", to_char(k.credit_date, 'YYYY-MM-DD') AS date, k.amount::float AS amount, k.reason, k.return_id AS "returnId", k.voided_at AS "voidedAt"
       FROM supplier_credit_note k WHERE k.bill_id = $1 ORDER BY k.id DESC`, [id])).rows;
  res.json({ bill, payments, credits });
}));

async function readBill(c, b) {
  const supplierId = toInt(b.supplierId);
  if (!Number.isInteger(supplierId)) return { error: "Choose a supplier" };
  const sup = (await c.query("SELECT id, payment_terms FROM supplier WHERE id = $1", [supplierId])).rows[0];
  if (!sup) return { error: "Supplier not found" };
  const amount = money(b.amount);
  if (Number.isNaN(amount) || !(amount > 0)) return { error: "Enter the amount of the bill" };
  if (amount > 999999999) return { error: "The amount is too large" };
  const billDate = clean(b.billDate) || today();
  if (!isDay(billDate)) return { error: "Invalid bill date" };
  let dueDate = clean(b.dueDate);
  if (dueDate && !isDay(dueDate)) return { error: "Invalid due date" };
  if (!dueDate) { const days = Number(String(sup.payment_terms || "").match(/\d+/)?.[0]); if (days > 0 && days < 1000) dueDate = addDays(billDate, days); }
  if (dueDate && dueDate < billDate) return { error: "The due date is before the bill date" };
  let grnId = null;
  if (b.grnId !== undefined && b.grnId !== null && b.grnId !== "") {
    grnId = toInt(b.grnId);
    if (!Number.isInteger(grnId)) return { error: "Invalid GRN" };
  }
  const billUrl = clean(b.billUrl);
  if (billUrl && !/^https?:\/\//i.test(billUrl)) return { error: "Invalid bill photo" };
  return { supplierId, amount, billDate, dueDate, grnId, invoiceNo: clean(b.invoiceNo)?.slice(0, 60), note: clean(b.note)?.slice(0, 1000), billUrl: billUrl?.slice(0, 1000) };
}
const dupBill = async (c, p, exceptId) => {
  if (!p.invoiceNo) return false;
  return !!(await c.query("SELECT 1 FROM supplier_bill WHERE supplier_id = $1 AND lower(invoice_no) = lower($2) AND voided_at IS NULL AND ($3::int IS NULL OR id <> $3)", [p.supplierId, p.invoiceNo, exceptId || null])).rows.length;
};
router.post("/bills", authenticateToken, manage(async (req, res) => {
  const out = await inTx(async (c) => {
    const p = await readBill(c, req.body || {});
    if (p.error) return { ...p, status: 400 };
    if (await dupBill(c, p, null)) return { error: `This supplier already has a bill ${p.invoiceNo}`, status: 409 };
    const id = (await c.query(
      "INSERT INTO supplier_bill (supplier_id, grn_id, invoice_no, bill_date, due_date, amount, note, bill_url, created_by) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9) RETURNING id",
      [p.supplierId, p.grnId, p.invoiceNo, p.billDate, p.dueDate, p.amount, p.note, p.billUrl, currentUserId(req)])).rows[0].id;
    return { id };
  });
  if (out.error) return bad(res, out.status || 400, out.error);
  res.status(201).json({ id: out.id });
}));
router.put("/bills/:id", authenticateToken, manage(async (req, res) => {
  const id = toInt(req.params.id);
  if (!Number.isInteger(id)) return bad(res, 400, "Invalid bill");
  const out = await inTx(async (c) => {
    const cur = (await c.query("SELECT id, supplier_id FROM supplier_bill WHERE id = $1 AND voided_at IS NULL FOR UPDATE", [id])).rows[0];
    if (!cur) return { error: "Bill not found", status: 404 };
    const p = await readBill(c, req.body || {});
    if (p.error) return { ...p, status: 400 };
    const paid = (await c.query("SELECT (COALESCE((SELECT SUM(amount) FROM supplier_payment WHERE bill_id = $1 AND voided_at IS NULL), 0) + COALESCE((SELECT SUM(amount) FROM supplier_credit_note WHERE bill_id = $1 AND voided_at IS NULL), 0))::float AS s", [id])).rows[0].s;
    if (p.amount < paid - 0.001) return { error: `${paid.toFixed(2)} is already paid or credited on this bill. The amount cannot be less`, status: 409 };
    if (p.supplierId !== cur.supplier_id && paid > 0) return { error: "The supplier cannot be changed after a payment or a credit note", status: 409 };
    if (await dupBill(c, p, id)) return { error: `This supplier already has a bill ${p.invoiceNo}`, status: 409 };
    await c.query("UPDATE supplier_bill SET supplier_id=$2, grn_id=$3, invoice_no=$4, bill_date=$5, due_date=$6, amount=$7, note=$8, bill_url=$9, updated_at=CURRENT_TIMESTAMP WHERE id=$1",
      [id, p.supplierId, p.grnId, p.invoiceNo, p.billDate, p.dueDate, p.amount, p.note, p.billUrl]);
    return {};
  });
  if (out.error) return bad(res, out.status || 400, out.error);
  res.json({ ok: true });
}));
router.delete("/bills/:id", authenticateToken, manage(async (req, res) => {
  const id = toInt(req.params.id);
  if (!Number.isInteger(id)) return bad(res, 400, "Invalid bill");
  const out = await inTx(async (c) => {
    const cur = (await c.query("SELECT id FROM supplier_bill WHERE id = $1 AND voided_at IS NULL FOR UPDATE", [id])).rows[0];
    if (!cur) return { error: "Bill not found", status: 404 };
    if ((await c.query("SELECT 1 FROM supplier_payment WHERE bill_id = $1 AND voided_at IS NULL LIMIT 1", [id])).rows.length) return { error: "This bill has payments. Void the payments first", status: 409 };
    if ((await c.query("SELECT 1 FROM supplier_credit_note WHERE bill_id = $1 AND voided_at IS NULL LIMIT 1", [id])).rows.length) return { error: "This bill has credit notes. Remove them first", status: 409 };
    await c.query("UPDATE supplier_bill SET voided_at = CURRENT_TIMESTAMP, voided_by = $2 WHERE id = $1", [id, currentUserId(req)]);
    return {};
  });
  if (out.error) return bad(res, out.status || 400, out.error);
  res.json({ ok: true });
}));

// ---------- pay a bill ----------
router.post("/bills/:id/pay", authenticateToken, manage(async (req, res) => {
  const id = toInt(req.params.id);
  if (!Number.isInteger(id)) return bad(res, 400, "Invalid bill");
  const b = req.body || {};
  const amount = money(b.amount);
  if (Number.isNaN(amount) || !(amount > 0)) return bad(res, 400, "Enter the amount");
  const method = String(b.method || "").toUpperCase();
  if (!METHODS.includes(method)) return bad(res, 400, "Choose how it is paid");
  const date = clean(b.date) || today();
  if (!isDay(date)) return bad(res, 400, "Invalid date");
  if (date > today()) return bad(res, 400, "The payment date is in the future");
  const accountId = toInt(b.accountId);
  if (!Number.isInteger(accountId)) return bad(res, 400, method === "CASH" ? "Choose the cash account" : "Choose the bank account");
  const chequeNo = clean(b.chequeNo)?.slice(0, 30), chequeDate = clean(b.chequeDate);
  if (method === "CHEQUE") {
    if (!chequeNo) return bad(res, 400, "Enter the cheque number");
    if (!chequeDate || !isDay(chequeDate)) return bad(res, 400, "Enter the date on the cheque");
  }
  const uid = currentUserId(req);
  const out = await inTx(async (c) => {
    const bill = (await c.query("SELECT id, supplier_id, invoice_no FROM supplier_bill WHERE id = $1 AND voided_at IS NULL FOR UPDATE", [id])).rows[0];
    if (!bill) return { error: "Bill not found", status: 404 };
    const cur = await loadBill(c, id);
    if (amount > cur.balance + 0.001) return { error: `Only ${cur.balance.toFixed(2)} is still owed on this bill`, status: 409 };
    const acc = (await c.query("SELECT id, kind, is_active FROM bank_account WHERE id = $1", [accountId])).rows[0];
    if (!acc) return { error: "Account not found", status: 404 };
    if (method === "CASH" && acc.kind !== "CASH") return { error: "Cash is paid from a Cash account", status: 400 };
    if (method !== "CASH" && acc.kind !== "BANK") return { error: "Choose a bank account", status: 400 };
    const pid = (await c.query("INSERT INTO supplier_payment (bill_id, amount, method, paid_at, account_id, reference, created_by) VALUES ($1,$2,$3,$4,$5,$6,$7) RETURNING id",
      [id, amount, method, date, accountId, clean(b.reference)?.slice(0, 80), uid])).rows[0].id;
    if (method === "CHEQUE") {
      if (!acc.is_active) return { error: "This account is inactive", status: 409 };
      if ((await c.query("SELECT 1 FROM supplier_cheque WHERE account_id = $1 AND lower(cheque_no) = lower($2) AND status <> 'CANCELLED'", [accountId, chequeNo])).rows.length) return { error: `Cheque ${chequeNo} is already used on this account`, status: 409 };
      await c.query("INSERT INTO supplier_cheque (payment_id, bill_id, supplier_id, account_id, cheque_no, cheque_date, amount, created_by) VALUES ($1,$2,$3,$4,$5,$6,$7,$8)", [pid, id, bill.supplier_id, accountId, chequeNo, chequeDate, amount, uid]);
      return { id: pid };
    }
    const bank = bankModule();
    if (!bank?.payOut) return { error: "Bank accounts are not set up on the server", status: 500 };
    const sup = (await c.query("SELECT name FROM supplier WHERE id = $1", [bill.supplier_id])).rows[0];
    const o = await bank.payOut(c, { accountId, amount, date, title: `Supplier payment: ${sup?.name || ""}`.slice(0, 160), note: [bill.invoice_no && `Bill ${bill.invoice_no}`, clean(b.reference)].filter(Boolean).join(" - "), userId: uid, supplierPaymentId: pid });
    if (o.error) return o;
    return { id: pid };
  });
  if (out.error) return bad(res, out.status || 400, out.error);
  res.status(201).json({ id: out.id });
}));

// ---------- credit notes ----------
router.get("/returns", authenticateToken, guard(async (req, res) => {
  if (!hasReturn) return res.json([]);
  const sup = toInt(req.query.supplier);
  const r = await pool.query(
    `SELECT r.id, r.return_no AS "returnNo", r.supplier_id AS "supplierId", r.credit_note_no AS "creditNo", r.credit_amount::float AS amount, r.reason
       FROM supplier_return r
      WHERE r.status = 'CREDITED' AND COALESCE(r.credit_amount, 0) > 0 AND ($1::int IS NULL OR r.supplier_id = $1)
        AND NOT EXISTS (SELECT 1 FROM supplier_credit_note k WHERE k.return_id = r.id AND k.voided_at IS NULL)
      ORDER BY r.id DESC LIMIT 100`, [Number.isInteger(sup) ? sup : null]);
  res.json(r.rows);
}));
router.post("/bills/:id/credit", authenticateToken, manage(async (req, res) => {
  const id = toInt(req.params.id);
  if (!Number.isInteger(id)) return bad(res, 400, "Invalid bill");
  const b = req.body || {};
  const amount = money(b.amount);
  if (Number.isNaN(amount) || !(amount > 0)) return bad(res, 400, "Enter the amount of the credit note");
  const date = clean(b.date) || today();
  if (!isDay(date)) return bad(res, 400, "Invalid date");
  if (date > today()) return bad(res, 400, "The date is in the future");
  const creditNo = clean(b.creditNo)?.slice(0, 60);
  let returnId = null;
  if (b.returnId !== undefined && b.returnId !== null && b.returnId !== "") { returnId = toInt(b.returnId); if (!Number.isInteger(returnId)) return bad(res, 400, "Invalid return"); }
  const out = await inTx(async (c) => {
    const bill = (await c.query("SELECT id, supplier_id FROM supplier_bill WHERE id = $1 AND voided_at IS NULL FOR UPDATE", [id])).rows[0];
    if (!bill) return { error: "Bill not found", status: 404 };
    const cur = await loadBill(c, id);
    if (amount > cur.balance + 0.001) return { error: `Only ${cur.balance.toFixed(2)} is still owed on this bill. A credit note cannot be more than that`, status: 409 };
    if (creditNo && (await c.query("SELECT 1 FROM supplier_credit_note WHERE supplier_id = $1 AND lower(credit_no) = lower($2) AND voided_at IS NULL", [bill.supplier_id, creditNo])).rows.length) return { error: `Credit note ${creditNo} is already recorded for this supplier`, status: 409 };
    if (returnId !== null) {
      if (!hasReturn) return { error: "Supplier returns are not available", status: 400 };
      const rt = (await c.query("SELECT id, supplier_id FROM supplier_return WHERE id = $1", [returnId])).rows[0];
      if (!rt || rt.supplier_id !== bill.supplier_id) return { error: "This return belongs to another supplier", status: 400 };
      if ((await c.query("SELECT 1 FROM supplier_credit_note WHERE return_id = $1 AND voided_at IS NULL", [returnId])).rows.length) return { error: "This return is already applied to a bill", status: 409 };
    }
    const nid = (await c.query("INSERT INTO supplier_credit_note (supplier_id, bill_id, credit_no, credit_date, amount, reason, return_id, created_by) VALUES ($1,$2,$3,$4,$5,$6,$7,$8) RETURNING id",
      [bill.supplier_id, id, creditNo, date, amount, clean(b.reason)?.slice(0, 300), returnId, currentUserId(req)])).rows[0].id;
    return { id: nid };
  });
  if (out.error) return bad(res, out.status || 400, out.error);
  res.status(201).json({ id: out.id });
}));
router.delete("/credit-notes/:id", authenticateToken, manage(async (req, res) => {
  const id = toInt(req.params.id);
  if (!Number.isInteger(id)) return bad(res, 400, "Invalid credit note");
  const r = await pool.query("UPDATE supplier_credit_note SET voided_at = CURRENT_TIMESTAMP, voided_by = $2 WHERE id = $1 AND voided_at IS NULL RETURNING id", [id, currentUserId(req)]);
  if (!r.rows.length) return bad(res, 404, "Credit note not found");
  res.json({ ok: true });
}));

// the payment is taken back: a cheque still with the supplier is cancelled, other money goes back to the account
async function voidPayment(c, paymentId, uid, reason) {
  const p = (await c.query("SELECT id, method FROM supplier_payment WHERE id = $1 AND voided_at IS NULL FOR UPDATE", [paymentId])).rows[0];
  if (!p) return { error: "Payment not found", status: 404 };
  if (p.method === "CHEQUE") {
    const ch = (await c.query("SELECT id, status FROM supplier_cheque WHERE payment_id = $1 FOR UPDATE", [paymentId])).rows[0];
    if (ch?.status === "CLEARED") return { error: "This cheque is already cleared by the bank, so it cannot be voided", status: 409 };
    if (ch) await c.query("UPDATE supplier_cheque SET status = 'CANCELLED', reason = COALESCE($2, reason) WHERE id = $1", [ch.id, reason || null]);
  } else {
    const bank = bankModule();
    if (bank?.voidSupplierPayment) await bank.voidSupplierPayment(c, paymentId);
  }
  await c.query("UPDATE supplier_payment SET voided_at = CURRENT_TIMESTAMP, voided_by = $2 WHERE id = $1", [paymentId, uid]);
  return {};
}
router.delete("/payments/:id", authenticateToken, manage(async (req, res) => {
  const id = toInt(req.params.id);
  if (!Number.isInteger(id)) return bad(res, 400, "Invalid payment");
  const out = await inTx((c) => voidPayment(c, id, currentUserId(req), "Payment voided"));
  if (out.error) return bad(res, out.status || 400, out.error);
  res.json({ ok: true });
}));

// ---------- cheques given to suppliers ----------
router.get("/cheques", authenticateToken, guard(async (req, res) => {
  const w = [], v = [];
  const st = String(req.query.status || "").toUpperCase();
  if (["ISSUED", "CLEARED", "CANCELLED"].includes(st)) { v.push(st); w.push(`c.status = $${v.length}`); }
  const text = clean(req.query.q); if (text) { v.push(text); w.push(`(c.cheque_no ILIKE '%' || $${v.length} || '%' OR s.name ILIKE '%' || $${v.length} || '%' OR b.invoice_no ILIKE '%' || $${v.length} || '%')`); }
  const where = w.length ? `WHERE ${w.join(" AND ")}` : "";
  const pageSize = Math.min(Math.max(toInt(req.query.pageSize) || 20, 1), 100);
  const page = Math.max(toInt(req.query.page) || 1, 1);
  const from = `FROM supplier_cheque c JOIN supplier s ON s.id = c.supplier_id JOIN supplier_bill b ON b.id = c.bill_id LEFT JOIN bank_account a ON a.id = c.account_id ${where}`;
  const rows = (await pool.query(
    `SELECT c.id, c.cheque_no AS "chequeNo", to_char(c.cheque_date, 'YYYY-MM-DD') AS "chequeDate", (c.cheque_date - CURRENT_DATE)::int AS "daysToDue", c.amount::float AS amount, c.status,
            s.id AS "supplierId", s.name AS "supplierName", b.id AS "billId", b.invoice_no AS "invoiceNo", c.account_id AS "accountId", a.bank_name AS "accountName", to_char(c.cleared_at, 'YYYY-MM-DD') AS "clearedAt", c.reason,
            COUNT(*) OVER ()::int AS total
       ${from} ORDER BY (c.status <> 'ISSUED'), c.cheque_date, c.id DESC LIMIT ${pageSize} OFFSET ${(page - 1) * pageSize}`, v)).rows;
  const sum = (await pool.query(`SELECT COALESCE(SUM(c.amount), 0)::float AS s ${from}`, v)).rows[0].s;
  res.json({ rows: rows.map(({ total, ...x }) => x), total: rows[0]?.total || 0, totalAmount: r2(sum), page, pageSize });
}));
router.post("/cheques/:id/clear", authenticateToken, manage(async (req, res) => {
  const id = toInt(req.params.id);
  if (!Number.isInteger(id)) return bad(res, 400, "Invalid cheque");
  const date = clean(req.body?.date) || today();
  if (!isDay(date)) return bad(res, 400, "Invalid date");
  if (date > today()) return bad(res, 400, "The date is in the future");
  const out = await inTx(async (c) => {
    const ch = (await c.query("SELECT c.*, s.name AS supplier, b.invoice_no FROM supplier_cheque c JOIN supplier s ON s.id = c.supplier_id JOIN supplier_bill b ON b.id = c.bill_id WHERE c.id = $1 FOR UPDATE OF c", [id])).rows[0];
    if (!ch) return { error: "Cheque not found", status: 404 };
    if (ch.status !== "ISSUED") return { error: "Only a cheque that is still with the supplier can be cleared", status: 409 };
    const bank = bankModule();
    if (!bank?.payOut) return { error: "Bank accounts are not set up on the server", status: 500 };
    const o = await bank.payOut(c, { accountId: ch.account_id, amount: Number(ch.amount), date, title: `Cheque ${ch.cheque_no}: ${ch.supplier}`.slice(0, 160), note: ch.invoice_no ? `Bill ${ch.invoice_no}` : null, userId: currentUserId(req), supplierPaymentId: ch.payment_id, check: false });   // the bank has already paid it
    if (o.error) return o;
    await c.query("UPDATE supplier_cheque SET status = 'CLEARED', cleared_at = $2 WHERE id = $1", [id, date]);
    return {};
  });
  if (out.error) return bad(res, out.status || 400, out.error);
  res.json({ ok: true });
}));
router.post("/cheques/:id/cancel", authenticateToken, manage(async (req, res) => {
  const id = toInt(req.params.id);
  if (!Number.isInteger(id)) return bad(res, 400, "Invalid cheque");
  const reason = clean(req.body?.reason)?.slice(0, 300);
  const out = await inTx(async (c) => {
    const ch = (await c.query("SELECT id, status, payment_id FROM supplier_cheque WHERE id = $1 FOR UPDATE", [id])).rows[0];
    if (!ch) return { error: "Cheque not found", status: 404 };
    if (ch.status !== "ISSUED") return { error: "Only a cheque that is still with the supplier can be cancelled", status: 409 };
    return voidPayment(c, ch.payment_id, currentUserId(req), reason);
  });
  if (out.error) return bad(res, out.status || 400, out.error);
  res.json({ ok: true });
}));

module.exports = router;