// routes/expense.routes.js   (NEW file)
// Finance > Expenses: the money the garage spends (rent, electricity, salaries, fuel, tea ...). Each expense can come out of a Cash / bank account.
// Mount (needs express.json(); a path different from the page route /expenses):   app.use("/expense-api", require("./routes/expense.routes"));
// No SQL to run: the tables expense_category and expense are created on the first request. Run menu_expenses.sql once for the menu + permission.
//
//   GET    /expense-api?q=&category=&account=&from=&to=&page=&pageSize=&all=1  -> { rows, total, totalAmount }   (voided expenses are not listed)
//   GET    /expense-api/summary?month=YYYY-MM                                  -> { today, month, lastMonth, byCategory, top, months }
//   GET    /expense-api/categories                                             -> [{ id, name, isActive, used }]
//   POST   /expense-api/categories   { name }      PUT /expense-api/categories/:id { name?, isActive? }
//   POST   /expense-api              { date, categoryId, amount, accountId?, paidTo?, reference?, memo?, billUrl? }
//   PUT    /expense-api/:id          same body (money is moved back and booked again when the amount / account / date changes)
//   DELETE /expense-api/:id          voids the expense and gives the money back to the account
// An expense paid from an account is a withdrawal on it (balance is checked, LKR accounts only). No account = paid outside the system (nothing moves).
// Permission "expense.manage" (menu_expenses.sql). Until that row exists everybody who can open the page may do it.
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
if (!pool || !authenticateToken) throw new Error("expense: the db / auth middleware path is wrong (check the two require lines at the top)");
const bankModule = () => tryLoad(["./bank_account.routes", "./bank_account"]);

const currentUserId = (req) => { const n = Number(req.user?.user_id ?? req.user?.id); return Number.isInteger(n) ? n : null; };
const toInt = (v) => { const t = String(v ?? "").trim(); const n = Number(t); return t !== "" && Number.isInteger(n) ? n : NaN; };
const r2 = (n) => Math.round((Number(n) + Number.EPSILON) * 100) / 100;
const money = (v) => { const n = Number(String(v ?? "").replace(/,/g, "").trim()); return Number.isFinite(n) ? r2(n) : NaN; };
const clean = (v) => { const s = String(v ?? "").trim(); return s === "" ? null : s; };
const isDay = (v) => /^\d{4}-\d{2}-\d{2}$/.test(String(v || ""));
const isMonth = (v) => /^\d{4}-(0[1-9]|1[0-2])$/.test(String(v || ""));
const pad = (n) => String(n).padStart(2, "0");
const today = () => { const d = new Date(); return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`; };
const bad = (res, code, message) => res.status(code).json({ message });
const SEED = ["Rent", "Electricity", "Water", "Salaries", "Fuel", "Tea / Meals", "Repairs & Maintenance", "Supplier payment", "Advertising", "Bank charges", "Other"];

let ready = null;
const ensure = () => (ready ||= (async () => {
  await pool.query(`
    CREATE TABLE IF NOT EXISTS expense_category (
      id         SERIAL PRIMARY KEY,
      name       VARCHAR(80) NOT NULL,
      is_active  BOOLEAN NOT NULL DEFAULT true,
      sort       INTEGER NOT NULL DEFAULT 0
    )`);
  await pool.query("CREATE UNIQUE INDEX IF NOT EXISTS expense_category_name_uq ON expense_category (lower(name))");
  const n = (await pool.query("SELECT COUNT(*)::int AS n FROM expense_category")).rows[0].n;
  if (!n) for (let i = 0; i < SEED.length; i++) await pool.query("INSERT INTO expense_category (name, sort) VALUES ($1, $2) ON CONFLICT DO NOTHING", [SEED[i], i]);
  await pool.query(`
    CREATE TABLE IF NOT EXISTS expense (
      id           SERIAL PRIMARY KEY,
      expense_date DATE NOT NULL DEFAULT CURRENT_DATE,
      category_id  INTEGER NOT NULL REFERENCES expense_category (id),
      amount       NUMERIC(16,2) NOT NULL CHECK (amount > 0),
      account_id   INTEGER,
      paid_to      VARCHAR(120),
      reference    VARCHAR(80),
      memo         TEXT,
      bill_url     TEXT,
      created_by   INTEGER,
      created_at   TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
      updated_at   TIMESTAMP,
      voided_at    TIMESTAMP,
      voided_by    INTEGER
    )`);
  await pool.query("CREATE INDEX IF NOT EXISTS expense_date_idx ON expense (expense_date, id)");
})().catch((e) => { ready = null; throw e; }));

// permission "expense.manage": a missing permission row allows everybody
async function canManage(req) {
  try {
    const r = await pool.query(
      `SELECT EXISTS (SELECT 1 FROM admin_user u JOIN admin_role r ON r.id = u.role_id WHERE u.id = $1 AND COALESCE(r.status, 'active') = 'active' AND m.id::text = ANY (r.privileges::text[])) AS ok
         FROM admin_uimenudata m WHERE m.perm_key = 'expense.manage' LIMIT 1`, [currentUserId(req)]);
    return r.rows.length ? r.rows[0].ok : true;
  } catch (e) { console.error("expense permission:", e.code, e.message); return true; }
}
const guard = (fn) => async (req, res) => {
  try { await ensure(); return await fn(req, res); }
  catch (e) { console.error("expense:", e.code, e.message); return bad(res, 500, "Server error"); }
};
const manage = (fn) => guard(async (req, res) => {
  if (!(await canManage(req))) return bad(res, 403, "You do not have permission to change expenses");
  return fn(req, res);
});
async function inTx(fn) {
  const c = await pool.connect();
  try { await c.query("BEGIN"); const out = await fn(c); if (out && out.error) { await c.query("ROLLBACK"); return out; } await c.query("COMMIT"); return out || {}; }
  catch (e) { await c.query("ROLLBACK").catch(() => {}); throw e; } finally { c.release(); }
}

const COLS = `e.id, to_char(e.expense_date, 'YYYY-MM-DD') AS date, e.category_id AS "categoryId", c.name AS category, e.amount::float AS amount,
  e.account_id AS "accountId", a.bank_name AS "accountName", a.kind AS "accountKind", e.paid_to AS "paidTo", e.reference, e.memo, e.bill_url AS "billUrl",
  e.created_at AS "createdAt", e.created_by AS "createdBy"`;
const FROM = `FROM expense e JOIN expense_category c ON c.id = e.category_id LEFT JOIN bank_account a ON a.id = e.account_id`;

// the bank tables are created by bank_account.routes.js; make sure they exist before they are joined
async function bankReady() {
  const b = bankModule();
  if (b?.ensure) await b.ensure();
  return b;
}
const filters = (q) => {
  const w = ["e.voided_at IS NULL"], v = [];
  const add = (sql, val) => { v.push(val); w.push(sql.replace("?", `$${v.length}`)); };
  const text = clean(q.q);
  if (text) { v.push(text); const n = `$${v.length}`; w.push(`(e.paid_to ILIKE '%' || ${n} || '%' OR e.reference ILIKE '%' || ${n} || '%' OR e.memo ILIKE '%' || ${n} || '%' OR c.name ILIKE '%' || ${n} || '%')`); }
  const cat = toInt(q.category); if (Number.isInteger(cat)) add("e.category_id = ?", cat);
  const acc = String(q.account || ""); if (acc === "none") w.push("e.account_id IS NULL"); else if (Number.isInteger(toInt(acc)) && acc !== "") add("e.account_id = ?", toInt(acc));
  if (isDay(q.from)) add("e.expense_date >= ?::date", q.from);
  if (isDay(q.to)) add("e.expense_date <= ?::date", q.to);
  return { where: w.join(" AND "), v };
};

// ---------- list ----------
router.get("/", authenticateToken, guard(async (req, res) => {
  await bankReady();
  const { where, v } = filters(req.query);
  const all = String(req.query.all || "") === "1";
  const pageSize = all ? 5000 : Math.min(Math.max(toInt(req.query.pageSize) || 10, 1), 100);
  const page = all ? 1 : Math.max(toInt(req.query.page) || 1, 1);
  const rows = (await pool.query(`SELECT ${COLS}, COUNT(*) OVER ()::int AS total ${FROM} WHERE ${where} ORDER BY e.expense_date DESC, e.id DESC LIMIT ${pageSize} OFFSET ${(page - 1) * pageSize}`, v)).rows;
  const sum = (await pool.query(`SELECT COALESCE(SUM(e.amount), 0)::float AS s ${FROM} WHERE ${where}`, v)).rows[0].s;
  res.json({ rows: rows.map(({ total, ...x }) => x), total: rows[0]?.total || 0, totalAmount: r2(sum), page, pageSize });
}));

// ---------- summary ----------
router.get("/summary", authenticateToken, guard(async (req, res) => {
  await bankReady();
  const t = today();
  const month = isMonth(req.query.month) ? req.query.month : t.slice(0, 7);
  const first = `${month}-01`;
  const lastFirst = (await pool.query("SELECT to_char($1::date - interval '1 month', 'YYYY-MM-DD') AS d", [first])).rows[0].d;
  const one = async (sql, v) => (await pool.query(sql, v)).rows[0].s;
  const base = "SELECT COALESCE(SUM(amount), 0)::float AS s FROM expense WHERE voided_at IS NULL";
  const [td, mo, lm] = await Promise.all([
    one(`${base} AND expense_date = $1::date`, [t]),
    one(`${base} AND expense_date >= $1::date AND expense_date < ($1::date + interval '1 month')`, [first]),
    one(`${base} AND expense_date >= $1::date AND expense_date < ($1::date + interval '1 month')`, [lastFirst]),
  ]);
  const byCategory = (await pool.query(
    `SELECT c.id, c.name, SUM(e.amount)::float AS total, COUNT(*)::int AS n FROM expense e JOIN expense_category c ON c.id = e.category_id
      WHERE e.voided_at IS NULL AND e.expense_date >= $1::date AND e.expense_date < ($1::date + interval '1 month')
      GROUP BY c.id, c.name ORDER BY total DESC`, [first])).rows;
  const months = (await pool.query(
    `SELECT to_char(m, 'YYYY-MM') AS month, COALESCE((SELECT SUM(amount) FROM expense WHERE voided_at IS NULL AND expense_date >= m AND expense_date < m + interval '1 month'), 0)::float AS total
       FROM generate_series(date_trunc('month', $1::date) - interval '5 months', date_trunc('month', $1::date), interval '1 month') m ORDER BY m`, [first])).rows;
  res.json({ month, today: r2(td), thisMonth: r2(mo), lastMonth: r2(lm), byCategory, top: byCategory[0] || null, months });
}));

// ---------- categories ----------
router.get("/categories", authenticateToken, guard(async (req, res) => {
  const r = await pool.query(`SELECT c.id, c.name, c.is_active AS "isActive", (SELECT COUNT(*)::int FROM expense e WHERE e.category_id = c.id AND e.voided_at IS NULL) AS used FROM expense_category c ORDER BY c.is_active DESC, c.sort, lower(c.name)`);
  res.json(r.rows);
}));
router.post("/categories", authenticateToken, manage(async (req, res) => {
  const name = clean(req.body?.name)?.slice(0, 80);
  if (!name) return bad(res, 400, "Enter the category name");
  try {
    const r = await pool.query("INSERT INTO expense_category (name, sort) VALUES ($1, COALESCE((SELECT MAX(sort) + 1 FROM expense_category), 0)) RETURNING id", [name]);
    res.status(201).json({ id: r.rows[0].id });
  } catch (e) { if (e.code === "23505") return bad(res, 409, "This category already exists"); throw e; }
}));
router.put("/categories/:id", authenticateToken, manage(async (req, res) => {
  const id = toInt(req.params.id);
  if (!Number.isInteger(id)) return bad(res, 400, "Invalid category");
  const name = req.body?.name === undefined ? null : clean(req.body.name)?.slice(0, 80);
  if (req.body?.name !== undefined && !name) return bad(res, 400, "Enter the category name");
  const act = typeof req.body?.isActive === "boolean" ? req.body.isActive : null;
  try {
    const r = await pool.query("UPDATE expense_category SET name = COALESCE($2, name), is_active = COALESCE($3, is_active) WHERE id = $1 RETURNING id", [id, name, act]);
    if (!r.rows.length) return bad(res, 404, "Category not found");
  } catch (e) { if (e.code === "23505") return bad(res, 409, "This category already exists"); throw e; }
  res.json({ ok: true });
}));

// ---------- add / edit ----------
function readBody(b) {
  const amount = money(b.amount);
  if (Number.isNaN(amount) || !(amount > 0)) return { error: "Enter the amount" };
  if (amount > 999999999) return { error: "The amount is too large" };
  const categoryId = toInt(b.categoryId);
  if (!Number.isInteger(categoryId)) return { error: "Choose a category" };
  const date = clean(b.date) || today();
  if (!isDay(date)) return { error: "Invalid date" };
  if (date > today()) return { error: "The date is in the future" };
  const accRaw = b.accountId === null || b.accountId === undefined || b.accountId === "" ? null : toInt(b.accountId);
  if (accRaw !== null && !Number.isInteger(accRaw)) return { error: "Invalid account" };
  const billUrl = clean(b.billUrl);
  if (billUrl && !/^https?:\/\//i.test(billUrl)) return { error: "Invalid bill photo" };
  return { amount, categoryId, date, accountId: accRaw, paidTo: clean(b.paidTo)?.slice(0, 120), reference: clean(b.reference)?.slice(0, 80), memo: clean(b.memo)?.slice(0, 1000), billUrl: billUrl?.slice(0, 1000) };
}
// the money side of an expense: voids the old withdrawal and books a new one (inside the same transaction)
async function book(c, id, p, userId) {
  const bank = bankModule();
  await (bank?.voidExpense ? bank.voidExpense(c, id) : Promise.resolve());
  if (p.accountId === null) return {};
  if (!bank?.spend) return { error: "Bank accounts are not set up on the server", status: 500 };
  const cat = (await c.query("SELECT name FROM expense_category WHERE id = $1", [p.categoryId])).rows[0];
  const out = await bank.spend(c, { accountId: p.accountId, amount: p.amount, date: p.date, title: `Expense: ${cat?.name || "Expense"}`, note: [p.paidTo, p.reference, p.memo].filter(Boolean).join(" - ").slice(0, 400), userId, expenseId: id });
  return out.error ? out : {};
}
async function checkCategory(c, categoryId, keepId) {
  const cat = (await c.query("SELECT id, is_active FROM expense_category WHERE id = $1", [categoryId])).rows[0];
  if (!cat) return { error: "Category not found", status: 400 };
  if (!cat.is_active && cat.id !== keepId) return { error: "This category is inactive", status: 409 };
  return {};
}
router.post("/", authenticateToken, manage(async (req, res) => {
  await bankReady();
  const p = readBody(req.body || {});
  if (p.error) return bad(res, 400, p.error);
  const uid = currentUserId(req);
  const out = await inTx(async (c) => {
    const k = await checkCategory(c, p.categoryId, null);
    if (k.error) return k;
    const id = (await c.query(
      "INSERT INTO expense (expense_date, category_id, amount, account_id, paid_to, reference, memo, bill_url, created_by) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9) RETURNING id",
      [p.date, p.categoryId, p.amount, p.accountId, p.paidTo, p.reference, p.memo, p.billUrl, uid])).rows[0].id;
    const m = await book(c, id, p, uid);
    if (m.error) return m;
    return { id };
  });
  if (out.error) return bad(res, out.status || 400, out.error);
  res.status(201).json({ id: out.id });
}));
router.put("/:id", authenticateToken, manage(async (req, res) => {
  await bankReady();
  const id = toInt(req.params.id);
  if (!Number.isInteger(id)) return bad(res, 400, "Invalid expense");
  const p = readBody(req.body || {});
  if (p.error) return bad(res, 400, p.error);
  const uid = currentUserId(req);
  const out = await inTx(async (c) => {
    const cur = (await c.query("SELECT id, category_id FROM expense WHERE id = $1 AND voided_at IS NULL FOR UPDATE", [id])).rows[0];
    if (!cur) return { error: "Expense not found", status: 404 };
    const k = await checkCategory(c, p.categoryId, cur.category_id);
    if (k.error) return k;
    await c.query(
      "UPDATE expense SET expense_date=$2, category_id=$3, amount=$4, account_id=$5, paid_to=$6, reference=$7, memo=$8, bill_url=$9, updated_at=CURRENT_TIMESTAMP WHERE id=$1",
      [id, p.date, p.categoryId, p.amount, p.accountId, p.paidTo, p.reference, p.memo, p.billUrl]);
    const m = await book(c, id, p, uid);   // the old withdrawal is voided first, so the balance check sees the money again
    if (m.error) return m;
    return {};
  });
  if (out.error) return bad(res, out.status || 400, out.error);
  res.json({ ok: true });
}));
router.delete("/:id", authenticateToken, manage(async (req, res) => {
  const id = toInt(req.params.id);
  if (!Number.isInteger(id)) return bad(res, 400, "Invalid expense");
  const out = await inTx(async (c) => {
    const r = await c.query("UPDATE expense SET voided_at = CURRENT_TIMESTAMP, voided_by = $2 WHERE id = $1 AND voided_at IS NULL RETURNING id", [id, currentUserId(req)]);
    if (!r.rows.length) return { error: "Expense not found", status: 404 };
    const bank = bankModule();
    if (bank?.voidExpense) await bank.voidExpense(c, id);
    return {};
  });
  if (out.error) return bad(res, out.status || 400, out.error);
  res.json({ ok: true });
}));

module.exports = router;