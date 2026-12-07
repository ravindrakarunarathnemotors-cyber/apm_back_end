// routes/bank_account.routes.js   (NEW file)
// Finance > Bank Accounts: bank / cash accounts, their transactions, balance and statement.
// Mount like invoice.routes.js (needs express.json()):   app.use("/api/bank-accounts", require("./routes/bank_account.routes"));
// No SQL to run: the tables bank_account and bank_account_txn are created on the first request.
//   GET    /api/bank-accounts?q=&kind=BANK|CASH&status=active|inactive   -> [{ id, kind, bankName, holderName, accountNo, accountType, currency, contactNo, openingBalance, balance, isActive, isDefault }]
//   GET    /api/bank-accounts/options                                    -> active accounts for a picker (invoice payment): [{ id, label, kind, currency, isDefault }]
//   POST   /api/bank-accounts                                            -> add { kind, bankName, holderName, accountNo, accountType, currency, contactNo, openingBalance, isActive, logo? (small image data URL) }
//   GET    /api/bank-accounts/:id                                        -> { account, recent: last 15, monthly: [{ month, credit, debit }] (last 6 months) }
//   PUT    /api/bank-accounts/:id                                        -> edit (the opening balance can be changed too: the balance follows)
//   PATCH  /api/bank-accounts/:id/status   { isActive }                  -> active / inactive (an inactive account takes no new money)
//   POST   /api/bank-accounts/:id/default                                -> the account that receives invoice payments when none is chosen (one per kind: Bank / Cash)
//   GET    /api/bank-accounts/:id/transactions?page&pageSize&from&to     -> { rows: [{ id, date, kind, title, note, amount, credit, balance, ... }], total }
//   POST   /api/bank-accounts/:id/deposit   { amount, date?, title?, note? }
//   POST   /api/bank-accounts/:id/withdraw  { amount, date?, title?, note? }   (never more than the balance)
//   POST   /api/bank-accounts/:id/transfer  { toId | external: { name, accountNo? }, amount, exchangeRate?, date?, note? }   (amount in the currency of :id; exchangeRate needed for another currency; never more than the balance)
//   DELETE /api/bank-accounts/:id/transactions/:tid   -> removes a manual transaction (a transfer removes both sides). Payments are removed by voiding the invoice payment.
//   GET    /api/bank-accounts/:id/statement?from=&to=   -> { account, from, to, openingBalance, rows, totalCredit, totalDebit, closingBalance }
// Invoice payments: invoice.routes.js calls  creditPayment(db, paymentId, bankAccountId?)  after a payment is saved and  voidPayment(db, paymentId)  when it is voided.
//   Without a chosen account: CASH goes to the default Cash account, CARD / BANK_TRANSFER / ONLINE / MOBILE_WALLET to the default Bank account (nothing is booked when there is none).
//   CREDIT (on account) and EXCHANGE are not money received: never booked. A CHEQUE is booked only when it is cleared (Cheque Register: creditCheque).
// Permission "bank.manage" (menu_bank_accounts.sql): add / edit / deposit / withdraw / transfer / delete. Until that permission row exists everybody who can open the page may do it.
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
if (!pool || !authenticateToken) throw new Error("bank_account: the db / auth middleware path is wrong (check the two require lines at the top)");

const currentUserId = (req) => {
  const n = Number(req.user?.user_id ?? req.user?.id);
  return Number.isInteger(n) ? n : null;
};
const toInt = (v) => {
  const n = Number(String(v ?? "").trim());
  return Number.isInteger(n) ? n : NaN;
};
const r2 = (n) => Math.round((Number(n) + Number.EPSILON) * 100) / 100;
const clean = (v) => { const s = String(v ?? "").trim(); return s === "" ? null : s; };
const money = (v) => { const s = String(v ?? "").replace(/,/g, "").trim(); const n = Number(s); return s === "" || !Number.isFinite(n) ? NaN : r2(n); };
const isDay = (v) => /^\d{4}-\d{2}-\d{2}$/.test(String(v || ""));
const today = () => new Date().toISOString().slice(0, 10);
const bad = (res, code, message) => res.status(code).json({ message });

const KINDS = ["BANK", "CASH"];
const ACCOUNT_TYPES = ["Saving", "Current", "Other"];
const CURRENCIES = ["LKR", "USD", "EUR", "GBP", "AUD", "AED"];

let ready = null;
const ensure = () => (ready ||= (async () => {
  await pool.query(`
    CREATE TABLE IF NOT EXISTS bank_account (
      id              SERIAL PRIMARY KEY,
      kind            VARCHAR(8)  NOT NULL DEFAULT 'BANK',
      bank_name       VARCHAR(120) NOT NULL,
      holder_name     VARCHAR(120),
      account_no      VARCHAR(60),
      account_type    VARCHAR(16),
      currency        VARCHAR(8)  NOT NULL DEFAULT 'LKR',
      contact_no      VARCHAR(40),
      opening_balance NUMERIC(16,2) NOT NULL DEFAULT 0,
      is_active       BOOLEAN NOT NULL DEFAULT true,
      is_default      BOOLEAN NOT NULL DEFAULT false,
      created_by      INTEGER,
      created_at      TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP
    )`);
  await pool.query("ALTER TABLE bank_account ADD COLUMN IF NOT EXISTS logo TEXT");   // small data-URL image (the bank logo)
  await pool.query(`
    CREATE TABLE IF NOT EXISTS bank_account_txn (
      id          SERIAL PRIMARY KEY,
      account_id  INTEGER NOT NULL REFERENCES bank_account (id),
      txn_date    DATE NOT NULL DEFAULT CURRENT_DATE,
      kind        VARCHAR(16) NOT NULL,            -- DEPOSIT / WITHDRAW / TRANSFER_IN / TRANSFER_OUT / PAYMENT
      amount      NUMERIC(16,2) NOT NULL CHECK (amount > 0),
      title       VARCHAR(160),
      note        TEXT,
      transfer_id INTEGER,                         -- the other side of a transfer
      payment_id  INTEGER,                         -- invoice_payment.id of a PAYMENT
      created_by  INTEGER,
      created_at  TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
      voided_at   TIMESTAMP
    )`);
  await pool.query("ALTER TABLE bank_account_txn ADD COLUMN IF NOT EXISTS expense_id INTEGER");   // set when the money went out as an Expense
  await pool.query("ALTER TABLE bank_account_txn ADD COLUMN IF NOT EXISTS supplier_payment_id INTEGER");   // set when the money went out as a supplier payment
  await pool.query("CREATE INDEX IF NOT EXISTS bank_account_txn_acc_idx ON bank_account_txn (account_id, txn_date, id)");
  await pool.query("CREATE INDEX IF NOT EXISTS bank_account_txn_pay_idx ON bank_account_txn (payment_id)");
})().catch((e) => { ready = null; throw e; }));

const CREDIT_SQL = `(t.kind IN ('DEPOSIT','TRANSFER_IN','PAYMENT'))`;
const SIGNED = `(CASE WHEN ${CREDIT_SQL} THEN t.amount ELSE -t.amount END)`;
const BAL_SQL = `(a.opening_balance + COALESCE((SELECT SUM(${SIGNED}) FROM bank_account_txn t WHERE t.account_id = a.id AND t.voided_at IS NULL), 0))::float`;
const ACC_COLS = `a.id, a.kind, a.bank_name AS "bankName", a.holder_name AS "holderName", a.account_no AS "accountNo", a.account_type AS "accountType", a.currency,
  a.contact_no AS "contactNo", a.logo, a.opening_balance::float AS "openingBalance", a.is_active AS "isActive", a.is_default AS "isDefault", ${BAL_SQL} AS balance`;

// permission "bank.manage": a missing permission row allows everybody
async function canManage(req) {
  try {
    const r = await pool.query(
      `SELECT EXISTS (SELECT 1 FROM admin_user u JOIN admin_role r ON r.id = u.role_id WHERE u.id = $1 AND COALESCE(r.status, 'active') = 'active' AND m.id::text = ANY (r.privileges::text[])) AS ok
         FROM admin_uimenudata m WHERE m.perm_key = 'bank.manage' LIMIT 1`, [currentUserId(req)]);
    return r.rows.length ? r.rows[0].ok : true;
  } catch (e) { console.error("bank permission:", e.code, e.message); return true; }
}
const guard = (fn) => async (req, res) => {
  try {
    await ensure();
    return await fn(req, res);
  } catch (e) { console.error("bank account:", e.code, e.message); return bad(res, 500, "Server error"); }
};
const manage = (fn) => guard(async (req, res) => {
  if (!(await canManage(req))) return bad(res, 403, "You do not have permission to change bank accounts");
  return fn(req, res);
});

const getAccount = async (db, id) => (await db.query(`SELECT ${ACC_COLS} FROM bank_account a WHERE a.id = $1`, [id])).rows[0] || null;

// ---------- list ----------
router.get("/", authenticateToken, guard(async (req, res) => {
  const q = clean(req.query.q);
  const kind = KINDS.includes(String(req.query.kind || "").toUpperCase()) ? String(req.query.kind).toUpperCase() : null;
  const st = String(req.query.status || "");
  const r = await pool.query(
    `SELECT ${ACC_COLS} FROM bank_account a
      WHERE ($1::text IS NULL OR a.bank_name ILIKE '%' || $1 || '%' OR a.holder_name ILIKE '%' || $1 || '%' OR a.account_no ILIKE '%' || $1 || '%')
        AND ($2::text IS NULL OR a.kind = $2)
        AND ($3 = '' OR ($3 = 'active' AND a.is_active) OR ($3 = 'inactive' AND NOT a.is_active))
      ORDER BY a.is_active DESC, a.kind, a.bank_name, a.id`, [q, kind, st]);
  res.json(r.rows);
}));

router.get("/options", authenticateToken, guard(async (req, res) => {
  const r = await pool.query(
    `SELECT a.id, a.kind, a.currency, a.is_default AS "isDefault", a.logo, ${BAL_SQL} AS balance,
            a.bank_name || CASE WHEN a.account_no IS NOT NULL THEN ' - ' || a.account_no ELSE '' END AS label
       FROM bank_account a WHERE a.is_active ORDER BY a.kind, a.bank_name, a.id`);
  res.json(r.rows);
}));

// ---------- add / edit ----------
function readBody(b) {
  const kind = String(b.kind || "BANK").toUpperCase();
  if (!KINDS.includes(kind)) return { error: "Select Bank or Cash" };
  const bankName = clean(b.bankName)?.slice(0, 120);
  if (!bankName) return { error: kind === "CASH" ? "Enter the account name" : "Enter the bank name" };
  const holderName = clean(b.holderName)?.slice(0, 120);
  const accountNo = clean(b.accountNo)?.slice(0, 60);
  const contactNo = clean(b.contactNo)?.slice(0, 40);
  if (kind === "BANK") {
    if (!holderName) return { error: "Enter the account holder name" };
    if (!accountNo) return { error: "Enter the account number" };
  }
  const currency = String(b.currency || "LKR").toUpperCase();
  if (!CURRENCIES.includes(currency)) return { error: "Select the currency" };
  const accountType = kind === "BANK" ? (ACCOUNT_TYPES.includes(b.accountType) ? b.accountType : "Saving") : null;
  const opening = b.openingBalance === undefined || b.openingBalance === null || String(b.openingBalance).trim() === "" ? 0 : money(b.openingBalance);
  if (Number.isNaN(opening)) return { error: "Enter the opening balance" };
  const isActive = b.isActive === undefined ? true : !(b.isActive === false || b.isActive === "false" || b.isActive === "inactive");
  let logo, setLogo = false;                    // logo: a small image as a data URL; "" / null removes it; not sent = unchanged
  if (b.logo !== undefined) {
    setLogo = true;
    logo = clean(b.logo);
    if (logo && (!/^data:image\/(png|jpeg|webp|gif);base64,[A-Za-z0-9+/=]+$/.test(logo) || logo.length > 300000)) return { error: "The logo must be a small PNG / JPG image" };
  }
  return { v: { kind, bankName, holderName, accountNo, accountType, currency, contactNo, opening, isActive, logo: logo || null, setLogo } };
}

router.post("/", authenticateToken, manage(async (req, res) => {
  const p = readBody(req.body || {});
  if (p.error) return bad(res, 400, p.error);
  const v = p.v;
  const dup = v.accountNo && (await pool.query("SELECT 1 FROM bank_account WHERE kind = 'BANK' AND lower(bank_name) = lower($1) AND account_no = $2", [v.bankName, v.accountNo])).rowCount;
  if (dup) return bad(res, 409, "This bank account is already added");
  const first = !(await pool.query("SELECT 1 FROM bank_account WHERE kind = $1 LIMIT 1", [v.kind])).rowCount;   // the first account of a kind receives the invoice payments
  const r = await pool.query(
    `INSERT INTO bank_account (kind, bank_name, holder_name, account_no, account_type, currency, contact_no, opening_balance, is_active, is_default, created_by, logo)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12) RETURNING id`,
    [v.kind, v.bankName, v.holderName, v.accountNo, v.accountType, v.currency, v.contactNo, v.opening, v.isActive, first && v.isActive, currentUserId(req), v.logo]);
  res.json({ id: r.rows[0].id });
}));

router.put("/:id", authenticateToken, manage(async (req, res) => {
  const id = toInt(req.params.id);
  if (!Number.isInteger(id)) return bad(res, 400, "Invalid account");
  const cur = await getAccount(pool, id);
  if (!cur) return bad(res, 404, "Account not found");
  const p = readBody({ ...req.body, kind: cur.kind });   // the kind (Bank / Cash) never changes
  if (p.error) return bad(res, 400, p.error);
  const v = p.v;
  if (v.currency !== cur.currency && (await pool.query("SELECT 1 FROM bank_account_txn WHERE account_id = $1 AND voided_at IS NULL LIMIT 1", [id])).rowCount)
    return bad(res, 409, "The currency cannot be changed after there are transactions");
  await pool.query(
    `UPDATE bank_account SET bank_name = $2, holder_name = $3, account_no = $4, account_type = $5, currency = $6, contact_no = $7, opening_balance = $8, is_active = $9,
            is_default = CASE WHEN $9 THEN is_default ELSE false END, logo = CASE WHEN $10::boolean THEN $11 ELSE logo END WHERE id = $1`,
    [id, v.bankName, v.holderName, v.accountNo, v.accountType, v.currency, v.contactNo, v.opening, v.isActive, v.setLogo, v.logo]);
  res.json({ ok: true });
}));

router.patch("/:id/status", authenticateToken, manage(async (req, res) => {
  const id = toInt(req.params.id);
  if (!Number.isInteger(id)) return bad(res, 400, "Invalid account");
  const on = !(req.body?.isActive === false || req.body?.isActive === "false");
  const r = await pool.query("UPDATE bank_account SET is_active = $2, is_default = CASE WHEN $2 THEN is_default ELSE false END WHERE id = $1 RETURNING id", [id, on]);
  if (!r.rowCount) return bad(res, 404, "Account not found");
  res.json({ ok: true });
}));

router.post("/:id/default", authenticateToken, manage(async (req, res) => {
  const id = toInt(req.params.id);
  if (!Number.isInteger(id)) return bad(res, 400, "Invalid account");
  const a = await getAccount(pool, id);
  if (!a) return bad(res, 404, "Account not found");
  if (!a.isActive) return bad(res, 409, "An inactive account cannot be the default");
  const c = await pool.connect();
  try {
    await c.query("BEGIN");
    await c.query("UPDATE bank_account SET is_default = false WHERE kind = $1", [a.kind]);
    await c.query("UPDATE bank_account SET is_default = true WHERE id = $1", [id]);
    await c.query("COMMIT");
  } catch (e) { await c.query("ROLLBACK").catch(() => {}); throw e; } finally { c.release(); }
  res.json({ ok: true });
}));

// ---------- one account: header, last transactions, monthly credit / debit ----------
router.get("/:id", authenticateToken, guard(async (req, res) => {
  const id = toInt(req.params.id);
  if (!Number.isInteger(id)) return bad(res, 400, "Invalid account");
  const account = await getAccount(pool, id);
  if (!account) return bad(res, 404, "Account not found");
  const recent = (await pool.query(
    `SELECT t.id, to_char(t.txn_date, 'YYYY-MM-DD') AS date, t.kind, COALESCE(t.title, t.kind) AS title, t.amount::float AS amount, ${CREDIT_SQL} AS credit
       FROM bank_account_txn t WHERE t.account_id = $1 AND t.voided_at IS NULL ORDER BY t.txn_date DESC, t.id DESC LIMIT 15`, [id])).rows;
  const monthly = (await pool.query(
    `SELECT to_char(m, 'YYYY-MM') AS key, to_char(m, 'Mon') AS month,
            COALESCE(SUM(t.amount) FILTER (WHERE ${CREDIT_SQL}), 0)::float AS credit,
            COALESCE(SUM(t.amount) FILTER (WHERE NOT ${CREDIT_SQL}), 0)::float AS debit
       FROM generate_series(date_trunc('month', CURRENT_DATE) - interval '5 months', date_trunc('month', CURRENT_DATE), interval '1 month') m
       LEFT JOIN bank_account_txn t ON t.account_id = $1 AND t.voided_at IS NULL AND date_trunc('month', t.txn_date) = m
      GROUP BY m ORDER BY m`, [id])).rows;
  const m = monthly[monthly.length - 1] || { credit: 0, debit: 0 };
  res.json({ account, recent, monthly, thisMonth: { credit: m.credit, debit: m.debit } });
}));

// ---------- transactions (with the balance after each one) ----------
async function txnRows(id, { from, to, limit, offset }) {
  const r = await pool.query(
    `WITH t AS (
       SELECT t.*, ${CREDIT_SQL} AS credit,
              (a.opening_balance + SUM(${SIGNED}) OVER (ORDER BY t.txn_date, t.id))::float AS balance
         FROM bank_account_txn t JOIN bank_account a ON a.id = t.account_id
        WHERE t.account_id = $1 AND t.voided_at IS NULL)
     SELECT id, to_char(txn_date, 'YYYY-MM-DD') AS date, kind, COALESCE(title, kind) AS title, note, amount::float AS amount, credit, balance, payment_id AS "paymentId", transfer_id AS "transferId",
            COUNT(*) OVER ()::int AS total
       FROM t WHERE ($2::date IS NULL OR txn_date >= $2::date) AND ($3::date IS NULL OR txn_date <= $3::date)
      ORDER BY txn_date DESC, id DESC LIMIT $4 OFFSET $5`, [id, from, to, limit, offset]);
  return r.rows;
}
router.get("/:id/transactions", authenticateToken, guard(async (req, res) => {
  const id = toInt(req.params.id);
  if (!Number.isInteger(id)) return bad(res, 400, "Invalid account");
  const pageSize = Math.min(Math.max(toInt(req.query.pageSize) || 10, 1), 100);
  const page = Math.max(toInt(req.query.page) || 1, 1);
  const from = isDay(req.query.from) ? req.query.from : null, to = isDay(req.query.to) ? req.query.to : null;
  const rows = await txnRows(id, { from, to, limit: pageSize, offset: (page - 1) * pageSize });
  res.json({ rows: rows.map(({ total, ...x }) => x), total: rows[0]?.total || 0, page, pageSize });
}));

// ---------- deposit / withdraw / transfer ----------
async function addTxn(db, id, kind, amount, { date, title, note, transferId = null, paymentId = null, userId }) {
  const r = await db.query(
    "INSERT INTO bank_account_txn (account_id, txn_date, kind, amount, title, note, transfer_id, payment_id, created_by) VALUES ($1, COALESCE($2::date, CURRENT_DATE), $3, $4, $5, $6, $7, $8, $9) RETURNING id",
    [id, date || null, kind, amount, title || null, note || null, transferId, paymentId, userId]);
  return r.rows[0].id;
}
function readMoneyBody(b) {
  const amount = money(b.amount);
  if (Number.isNaN(amount) || !(amount > 0)) return { error: "Enter the amount" };
  const date = clean(b.date);
  if (date && !isDay(date)) return { error: "Invalid date" };
  return { amount, date, title: clean(b.title)?.slice(0, 160), note: clean(b.note)?.slice(0, 500) };
}
// the accounts are locked while the balance is checked and the money moves
async function inTx(fn) {
  const c = await pool.connect();
  try { await c.query("BEGIN"); const out = await fn(c); if (out && out.error) { await c.query("ROLLBACK"); return out; } await c.query("COMMIT"); return out || {}; }
  catch (e) { await c.query("ROLLBACK").catch(() => {}); throw e; } finally { c.release(); }
}
async function lockActive(c, id) {
  const a = (await c.query("SELECT id, currency, is_active AS \"isActive\", bank_name AS \"bankName\" FROM bank_account WHERE id = $1 FOR UPDATE", [id])).rows[0];
  if (!a) return { error: "Account not found", status: 404 };
  if (!a.isActive) return { error: "This account is inactive", status: 409 };
  return { a };
}
const moveOne = (kind) => manage(async (req, res) => {
  const id = toInt(req.params.id);
  if (!Number.isInteger(id)) return bad(res, 400, "Invalid account");
  const p = readMoneyBody(req.body || {});
  if (p.error) return bad(res, 400, p.error);
  const out = await inTx(async (c) => {
    const l = await lockActive(c, id);
    if (l.error) return l;
    if (kind === "WITHDRAW" && p.amount > r2((await getAccount(c, id)).balance) + 0.001) return { error: "The withdrawal is more than the balance", status: 409 };
    await addTxn(c, id, kind, p.amount, { ...p, title: p.title || (kind === "DEPOSIT" ? "Deposit" : "Withdrawal"), userId: currentUserId(req) });
    return {};
  });
  if (out.error) return bad(res, out.status || 400, out.error);
  res.json({ ok: true });
});
router.post("/:id/deposit", authenticateToken, moveOne("DEPOSIT"));
router.post("/:id/withdraw", authenticateToken, moveOne("WITHDRAW"));

router.post("/:id/transfer", authenticateToken, manage(async (req, res) => {
  const from = toInt(req.params.id), to = toInt(req.body?.toId);
  if (!Number.isInteger(from)) return bad(res, 400, "Invalid account");
  // an account that is not in the system (a supplier, a person ...): only the money leaving this account is saved, with who got it in the memo
  const ext = req.body?.external;
  if (ext) {
    const name = clean(ext.name)?.slice(0, 120), no = clean(ext.accountNo)?.slice(0, 60);
    if (!name) return bad(res, 400, "Enter the name of the account the money goes to");
    const px = readMoneyBody(req.body || {});
    if (px.error) return bad(res, 400, px.error);
    const outx = await inTx(async (c) => {
      const l = await lockActive(c, from);
      if (l.error) return l;
      if (px.amount > r2((await getAccount(c, from)).balance) + 0.001) return { error: "The transfer is more than the balance", status: 409 };
      await addTxn(c, from, "TRANSFER_OUT", px.amount, { ...px, title: `Transfer to ${name}`, note: [px.note, no ? `Account ${no}` : null].filter(Boolean).join(" · ") || null, userId: currentUserId(req) });
      return {};
    });
    if (outx.error) return bad(res, outx.status || 400, outx.error);
    return res.json({ ok: true });
  }
  if (!Number.isInteger(to)) return bad(res, 400, "Select the account to transfer to");
  if (from === to) return bad(res, 400, "Select a different account");
  const p = readMoneyBody(req.body || {});
  if (p.error) return bad(res, 400, p.error);
  const out = await inTx(async (c) => {
    const [x, y] = from < to ? [from, to] : [to, from];      // lock in a fixed order (no deadlock with a transfer the other way)
    const lx = await lockActive(c, x); if (lx.error) return lx;
    const ly = await lockActive(c, y); if (ly.error) return ly;
    const a = from === x ? lx.a : ly.a, b = from === x ? ly.a : lx.a;
    // another currency: the exchange rate is needed (1 unit of the sending currency = rate units of the receiving currency)
    let rate = 1;
    if (a.currency !== b.currency) {
      rate = Number(String(req.body?.exchangeRate ?? "").replace(/,/g, ""));
      if (!Number.isFinite(rate) || !(rate > 0)) return { error: `Enter the exchange rate (1 ${a.currency} = ? ${b.currency})`, status: 400 };
    }
    const received = r2(p.amount * rate);
    if (!(received > 0)) return { error: "The amount is too small for this exchange rate", status: 400 };
    if (p.amount > r2((await getAccount(c, from)).balance) + 0.001) return { error: "The transfer is more than the balance", status: 409 };
    const rateNote = rate !== 1 ? `Rate 1 ${a.currency} = ${rate} ${b.currency}` : null;
    const note = [p.note, rateNote].filter(Boolean).join(" · ") || null;
    const outId = await addTxn(c, from, "TRANSFER_OUT", p.amount, { ...p, note, title: `Transfer to ${b.bankName}`, userId: currentUserId(req) });
    const inId = await addTxn(c, to, "TRANSFER_IN", received, { ...p, note, title: `Transfer from ${a.bankName}`, transferId: outId, userId: currentUserId(req) });
    await c.query("UPDATE bank_account_txn SET transfer_id = $2 WHERE id = $1", [outId, inId]);
    return {};
  });
  if (out.error) return bad(res, out.status || 400, out.error);
  res.json({ ok: true });
}));

router.delete("/:id/transactions/:tid", authenticateToken, manage(async (req, res) => {
  const id = toInt(req.params.id), tid = toInt(req.params.tid);
  if (!Number.isInteger(id) || !Number.isInteger(tid)) return bad(res, 400, "Invalid transaction");
  const t = (await pool.query("SELECT id, kind, transfer_id AS \"transferId\" FROM bank_account_txn WHERE id = $1 AND account_id = $2 AND voided_at IS NULL", [tid, id])).rows[0];
  if (!t) return bad(res, 404, "Transaction not found");
  if (t.kind === "PAYMENT") return bad(res, 409, "A payment is removed by voiding the payment on the invoice");
  const link = (await pool.query("SELECT expense_id, supplier_payment_id FROM bank_account_txn WHERE id = $1", [t.id])).rows[0] || {};
  if (link.expense_id) return bad(res, 409, "This is an expense. Remove it from the Expenses page");
  if (link.supplier_payment_id) return bad(res, 409, "This is a supplier payment. Void it on the Supplier Payables page");
  await pool.query("UPDATE bank_account_txn SET voided_at = CURRENT_TIMESTAMP WHERE id = ANY ($1::int[]) AND voided_at IS NULL", [[t.id, t.transferId].filter(Boolean)]);
  res.json({ ok: true });
}));

// ---------- statement ----------
router.get("/:id/statement", authenticateToken, guard(async (req, res) => {
  const id = toInt(req.params.id);
  if (!Number.isInteger(id)) return bad(res, 400, "Invalid account");
  const account = await getAccount(pool, id);
  if (!account) return bad(res, 404, "Account not found");
  const to = isDay(req.query.to) ? req.query.to : today();
  const from = isDay(req.query.from) ? req.query.from : to.slice(0, 8) + "01";
  if (from > to) return bad(res, 400, "The start date is after the end date");
  const before = (await pool.query(`SELECT COALESCE(SUM(${SIGNED}), 0)::float AS s FROM bank_account_txn t WHERE t.account_id = $1 AND t.voided_at IS NULL AND t.txn_date < $2::date`, [id, from])).rows[0].s;
  const opening = r2(account.openingBalance + before);
  const list = (await pool.query(
    `SELECT t.id, to_char(t.txn_date, 'YYYY-MM-DD') AS date, t.kind, COALESCE(t.title, t.kind) AS title, t.note, t.amount::float AS amount, ${CREDIT_SQL} AS credit
       FROM bank_account_txn t WHERE t.account_id = $1 AND t.voided_at IS NULL AND t.txn_date BETWEEN $2::date AND $3::date ORDER BY t.txn_date, t.id`, [id, from, to])).rows;
  let bal = opening, totalCredit = 0, totalDebit = 0;
  const rows = list.map((x) => { bal = r2(bal + (x.credit ? x.amount : -x.amount)); if (x.credit) totalCredit = r2(totalCredit + x.amount); else totalDebit = r2(totalDebit + x.amount); return { ...x, balance: bal }; });
  res.json({ account, from, to, openingBalance: opening, rows, totalCredit, totalDebit, closingBalance: bal });
}));

// ---------- hooks used by invoice.routes.js ----------
// A payment that was saved on an invoice is booked as a credit on a bank / cash account. Never throws: a problem here must not stop the payment.
async function creditPayment(db, paymentId, bankAccountId) {
  let sp = false;
  try { await db.query("SAVEPOINT bank_cr"); sp = true; } catch (_) { /* not in a transaction */ }
  try {
    await ensure();
    const p = (await db.query(
      `SELECT p.id, p.amount::float AS amount, p.method, to_char(p.paid_at, 'YYYY-MM-DD') AS date, p.reference, i.invoice_no AS no
         FROM invoice_payment p JOIN invoice i ON i.id = p.invoice_id WHERE p.id = $1`, [paymentId])).rows[0];
    if (!p || p.method === "CREDIT" || p.method === "EXCHANGE" || p.method === "CHEQUE") {   // a cheque is credited only when it is cleared (creditCheque)
      if (sp) await db.query("RELEASE SAVEPOINT bank_cr"); return null; }
    let acc = null;
    const chosen = toInt(bankAccountId);
    if (Number.isInteger(chosen)) acc = (await db.query("SELECT id FROM bank_account WHERE id = $1 AND is_active", [chosen])).rows[0];
    if (!acc) acc = (await db.query("SELECT id FROM bank_account WHERE is_default AND is_active AND kind = $1 LIMIT 1", [p.method === "CASH" ? "CASH" : "BANK"])).rows[0];
    let id = null;
    if (acc) {
      id = await addTxn(db, acc.id, "PAYMENT", p.amount, { date: p.date, title: `Payment Credited (${p.no || `payment-${p.id}`})`, note: [p.method, p.reference].filter(Boolean).join(" - "), paymentId: p.id, userId: null });
    }
    if (sp) await db.query("RELEASE SAVEPOINT bank_cr");
    return id;
  } catch (e) {
    if (sp) { try { await db.query("ROLLBACK TO SAVEPOINT bank_cr"); } catch (_) { /* ignore */ } }
    console.error("bank creditPayment:", e.code, e.message);
    return null;
  }
}
// The payment was voided: its credit leaves the account.
async function voidPayment(db, paymentId) {
  let sp = false;
  try { await db.query("SAVEPOINT bank_vd"); sp = true; } catch (_) { /* ignore */ }
  try {
    await ensure();
    await db.query("UPDATE bank_account_txn SET voided_at = CURRENT_TIMESTAMP WHERE payment_id = $1 AND voided_at IS NULL", [paymentId]);
    if (sp) await db.query("RELEASE SAVEPOINT bank_vd");
  } catch (e) {
    if (sp) { try { await db.query("ROLLBACK TO SAVEPOINT bank_vd"); } catch (_) { /* ignore */ } }
    console.error("bank voidPayment:", e.code, e.message);
  }
}

// Cheque Register (cheque.routes.js): the bank cleared the cheque -> the money is in the account it was deposited to. The credit is tied to the invoice payment, so voiding that payment takes it back.
async function creditCheque(db, { accountId, amount, date, title, note, paymentId, userId }) {
  await ensure();
  return addTxn(db, accountId, "PAYMENT", amount, { date, title, note, paymentId, userId });
}
// a bank charge (for example the charge of a returned cheque): money out of the account
async function chargeFee(db, { accountId, amount, date, title, note, userId }) {
  await ensure();
  return addTxn(db, accountId, "WITHDRAW", amount, { date, title, note, userId });
}

// Expenses (expense.routes.js): money paid out of an account. Locks the account, checks the balance, books a withdrawal tied to the expense.
async function spend(db, { accountId, amount, date, title, note, userId, expenseId }) {
  await ensure();
  const l = await lockActive(db, accountId);
  if (l.error) return l;
  if (l.a.currency !== "LKR") return { error: "Expenses are recorded in LKR. Choose an LKR account", status: 409 };
  const acc = await getAccount(db, accountId);
  if (amount > r2(acc.balance) + 0.001) return { error: `Not enough money in ${l.a.bankName} (balance ${acc.balance.toFixed(2)})`, status: 409 };
  const id = await addTxn(db, accountId, "WITHDRAW", amount, { date, title, note, userId });
  await db.query("UPDATE bank_account_txn SET expense_id = $2 WHERE id = $1", [id, expenseId]);
  return { txnId: id };
}
// the expense was changed / removed: its money goes back to the account
async function voidExpense(db, expenseId) {
  await ensure();
  await db.query("UPDATE bank_account_txn SET voided_at = CURRENT_TIMESTAMP WHERE expense_id = $1 AND voided_at IS NULL", [expenseId]);
}

// Supplier Payables (payable.routes.js): money paid to a supplier. check = false for a cheque the bank has already cleared (the bank does not ask us).
async function payOut(db, { accountId, amount, date, title, note, userId, supplierPaymentId, check = true }) {
  await ensure();
  const l = await lockActive(db, accountId);
  if (l.error) return l;
  if (l.a.currency !== "LKR") return { error: "Supplier payments are recorded in LKR. Choose an LKR account", status: 409 };
  if (check) {
    const acc = await getAccount(db, accountId);
    if (amount > r2(acc.balance) + 0.001) return { error: `Not enough money in ${l.a.bankName} (balance ${acc.balance.toFixed(2)})`, status: 409 };
  }
  const id = await addTxn(db, accountId, "WITHDRAW", amount, { date, title, note, userId });
  await db.query("UPDATE bank_account_txn SET supplier_payment_id = $2 WHERE id = $1", [id, supplierPaymentId]);
  return { txnId: id };
}
async function voidSupplierPayment(db, supplierPaymentId) {
  await ensure();
  await db.query("UPDATE bank_account_txn SET voided_at = CURRENT_TIMESTAMP WHERE supplier_payment_id = $1 AND voided_at IS NULL", [supplierPaymentId]);
}

module.exports = router;
module.exports.payOut = payOut;
module.exports.voidSupplierPayment = voidSupplierPayment;
module.exports.ensure = ensure;
module.exports.spend = spend;
module.exports.voidExpense = voidExpense;
module.exports.creditCheque = creditCheque;
module.exports.chargeFee = chargeFee;
module.exports.creditPayment = creditPayment;
module.exports.voidPayment = voidPayment;