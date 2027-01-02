const express = require("express");
const fs = require("fs");
const path = require("path");
const { randomBytes } = require("crypto");
const authenticateToken = require("../middleware/authMiddleware");
const pool = require("../config/db");

// Estimates (price quotations for a customer). Mount it in app.js:   app.use("/estimate", require("./routes/estimate.routes"));
// A customer gets an estimate BEFORE a job is started. Status:  DRAFT -> SENT -> APPROVED -> CONVERTED (job made)  or  REJECTED.  EXPIRED is not stored: a DRAFT / SENT estimate past "valid until" is shown as EXPIRED.
// Money: the same VAT settings as the invoice (Settings > Tax & invoice: VAT %, "Prices include VAT") are copied into the estimate when it is created.
const router = express.Router();
const TZ = "Asia/Colombo";
const COMPANY = "KARUNARATHNE AUTO ZONE";
const VALID_DAYS = 14;                   // a new estimate is valid for 14 days by default
const INITIAL_COMPLETED_STAGES = 3;      // a job starts with Add Customer, Customer Category and Consultant done (same as Start Job)

const r2 = (n) => Math.round((Number(n) || 0) * 100) / 100;
const toInt = (v) => { const s = String(v ?? "").trim(); if (s === "") return NaN; const n = Number(s); return Number.isInteger(n) ? n : NaN; };
const clean = (v) => { if (v === undefined || v === null) return null; const s = String(v).trim(); return s === "" ? null : s; };
const currentUserId = (req) => { const n = Number(req.user?.user_id ?? req.user?.id); return Number.isInteger(n) ? n : null; };
const fail = (status, message) => Object.assign(new Error(message), { status, expose: true });
const todayColombo = () => new Date().toLocaleDateString("en-CA", { timeZone: TZ });
const addDays = (iso, n) => { const d = new Date(`${iso}T00:00:00Z`); d.setUTCDate(d.getUTCDate() + n); return d.toISOString().slice(0, 10); };
const isDate = (s) => /^\d{4}-\d{2}-\d{2}$/.test(String(s || "")) && !Number.isNaN(Date.parse(s));
const normPhone = (v) => { let s = String(v ?? "").replace(/[\s\-()]/g, ""); if (/^\+94\d{9}$/.test(s)) s = `0${s.slice(3)}`; return /^\d{10,11}$/.test(s) ? s : null; };
const idOf = (req) => { const n = toInt(req.params.id); if (!Number.isInteger(n) || n < 1) throw fail(404, "Estimate not found"); return n; };
const noOf = (id) => `EST-${String(id).padStart(5, "0")}`;
const EFFECTIVE = `CASE WHEN e.status IN ('DRAFT','SENT') AND e.valid_until < (now() AT TIME ZONE '${TZ}')::date THEN 'EXPIRED' ELSE e.status END`;

// The estimate document comes from the staff's browser (same as the Customer Approval estimate): scripts / event handlers are removed before it is stored behind the public link.
const cleanDoc = (h) => String(h || "").slice(0, 400000)
  .replace(/<script[\s\S]*?<\/script\s*>/gi, "").replace(/<(iframe|object|embed|link|meta)\b[^>]*>/gi, "")
  .replace(/\son\w+\s*=\s*("[^"]*"|'[^']*'|[^\s>]+)/gi, "").replace(/javascript:/gi, "");
let LETTERHEAD_BG = "";   // the company letterhead picture (the same file the Customer Approval estimate uses, in this folder)
try { LETTERHEAD_BG = `data:image/jpeg;base64,${fs.readFileSync(path.join(__dirname, "invoice_letterhead.jpg")).toString("base64")}`; }
catch (e) { console.error("estimate page: invoice_letterhead.jpg not found in routes - the public estimate is shown without the letterhead:", e.message); }

// ---------- tables (created on the first request; nothing to run by hand)
let ready = null;
function ensureTables() {
  if (!ready) ready = (async () => {
    await pool.query(`
      CREATE TABLE IF NOT EXISTS estimate (
        id              serial PRIMARY KEY,
        estimate_no     text UNIQUE,
        customer_id     integer REFERENCES customer(id),          -- NULL = a NEW customer who is not registered yet (new_customer_name / new_contact): registered when the job is made
        new_customer_name text, new_contact text, new_vehicle_type text,
        vehicle_id      integer REFERENCES customer_vehicle(id) ON DELETE SET NULL,
        reg_no          text NOT NULL,
        department_id   integer REFERENCES department(id) ON DELETE SET NULL,
        consultant_id   integer,
        valid_until     date NOT NULL,
        matter          text,
        note            text,
        status          text NOT NULL DEFAULT 'DRAFT',
        parts_markup    numeric NOT NULL DEFAULT 0,
        discount        numeric NOT NULL DEFAULT 0,
        vat_on          boolean NOT NULL DEFAULT true,
        vat_percent     numeric NOT NULL DEFAULT 18,
        tax_inclusive   boolean NOT NULL DEFAULT false,
        labour_total    numeric NOT NULL DEFAULT 0,
        parts_total     numeric NOT NULL DEFAULT 0,
        vat_amount      numeric NOT NULL DEFAULT 0,
        total           numeric NOT NULL DEFAULT 0,
        job_id          integer REFERENCES job(id) ON DELETE SET NULL,
        created_by      integer, created_at timestamptz NOT NULL DEFAULT now(),
        updated_by      integer, updated_at timestamptz NOT NULL DEFAULT now(),
        sent_at         timestamptz, approved_at timestamptz, approved_by integer, rejected_reason text
      );
      CREATE TABLE IF NOT EXISTS estimate_repair (
        id serial PRIMARY KEY, estimate_id integer NOT NULL REFERENCES estimate(id) ON DELETE CASCADE,
        description text NOT NULL, repair_type text, qty integer NOT NULL DEFAULT 1, unit_price numeric NOT NULL DEFAULT 0, sort_no integer NOT NULL DEFAULT 0
      );
      CREATE TABLE IF NOT EXISTS estimate_part (
        id serial PRIMARY KEY, estimate_id integer NOT NULL REFERENCES estimate(id) ON DELETE CASCADE,
        part_id integer, name text NOT NULL, brand text, quality text, qty numeric NOT NULL DEFAULT 1, unit_price numeric NOT NULL DEFAULT 0, sort_no integer NOT NULL DEFAULT 0
      );
      ALTER TABLE estimate_repair ADD COLUMN IF NOT EXISTS markup_percent numeric NOT NULL DEFAULT 0;
      ALTER TABLE estimate_part   ADD COLUMN IF NOT EXISTS markup_percent numeric NOT NULL DEFAULT 0;
      -- older estimates had ONE adjustment % for all spare parts: move it onto the lines (once), the estimate level value is no longer used
      UPDATE estimate_part p SET markup_percent = e.parts_markup FROM estimate e WHERE e.id = p.estimate_id AND e.parts_markup > 0 AND p.markup_percent = 0;
      UPDATE estimate SET parts_markup = 0 WHERE parts_markup <> 0;
      ALTER TABLE estimate ALTER COLUMN customer_id DROP NOT NULL;
      ALTER TABLE estimate ADD COLUMN IF NOT EXISTS new_customer_name text;
      ALTER TABLE estimate ADD COLUMN IF NOT EXISTS new_contact text;
      ALTER TABLE estimate ADD COLUMN IF NOT EXISTS new_vehicle_type text;
      ALTER TABLE estimate ADD COLUMN IF NOT EXISTS mileage_km integer;
      ALTER TABLE estimate ADD COLUMN IF NOT EXISTS public_token text;
      ALTER TABLE estimate ADD COLUMN IF NOT EXISTS public_html text;
      CREATE INDEX IF NOT EXISTS estimate_public_token_idx ON estimate (public_token);
      CREATE INDEX IF NOT EXISTS estimate_customer_idx ON estimate (customer_id);
      CREATE INDEX IF NOT EXISTS estimate_status_idx ON estimate (status, created_at);
      CREATE INDEX IF NOT EXISTS estimate_repair_est_idx ON estimate_repair (estimate_id);
      CREATE INDEX IF NOT EXISTS estimate_part_est_idx ON estimate_part (estimate_id);`);
  })().catch((e) => { ready = null; throw e; });
  return ready;
}

// ---------- invoice settings (VAT) - read the same way the invoice does
async function vatSettings(db = pool) {
  const out = { vatDefaultOn: true, vatInclusive: false, vatPercent: 18 };
  try {
    const old = (await db.query("SELECT vat_percent::float AS p, vat_default_on AS d FROM invoice_setting WHERE id = 1").catch(() => ({ rows: [] }))).rows[0];
    if (old) { out.vatPercent = old.p; out.vatDefaultOn = old.d; }
    const r = await db.query("SELECT key, value FROM app_setting WHERE group_key = 'invoice' AND key = ANY($1::text[])", [["vatDefaultOn", "vatInclusive", "vatPercent"]]);
    for (const x of r.rows) out[x.key] = x.value;
  } catch (_) { /* defaults */ }
  return { vatDefaultOn: out.vatDefaultOn !== false, vatInclusive: out.vatInclusive === true, vatPercent: Number(out.vatPercent) || 0 };
}

// ---------- permissions (a permission whose row does not exist yet allows everybody; run permissions_estimate.sql to control them per role)
const PERMS = { create: "estimate.create", edit: "estimate.edit", remove: "estimate.delete", convert: "estimate.convert" };
async function permsOf(req) {
  const out = {}; for (const k of Object.keys(PERMS)) out[k] = true;
  try {
    const r = await pool.query(
      `SELECT m.perm_key AS k, EXISTS (SELECT 1 FROM admin_user u JOIN admin_role r ON r.id = u.role_id WHERE u.id = $1 AND COALESCE(r.status, 'active') = 'active' AND m.id::text = ANY (r.privileges::text[])) AS ok
         FROM admin_uimenudata m WHERE m.perm_key = ANY ($2::text[])`, [currentUserId(req), Object.values(PERMS)]);
    for (const [name, key] of Object.entries(PERMS)) { const row = r.rows.find((x) => x.k === key); if (row) out[name] = row.ok; }
  } catch (e) { console.error("estimate permissions:", e.code, e.message); }
  return out;
}
const need = async (req, name, what) => { if (!(await permsOf(req))[name]) throw fail(403, `You do not have permission to ${what}`); };

// ---------- the money of one estimate
// every line has its own price adjustment %: line total = qty x price x (1 + % / 100)
const lineTotal = (x) => r2(x.qty * x.unit_price * (1 + (Number(x.markup_percent) || 0) / 100));
function totalsOf(repairs, parts, { discount = 0, vatOn = true, vatPercent = 0, inclusive = false }) {
  const labourBase = r2(repairs.reduce((s, x) => s + x.qty * x.unit_price, 0)), partsBase = r2(parts.reduce((s, x) => s + x.qty * x.unit_price, 0));
  const labour = r2(repairs.reduce((s, x) => s + lineTotal(x), 0));
  const partsSum = r2(parts.reduce((s, x) => s + lineTotal(x), 0));
  const sub = r2(labour + partsSum);
  const disc = Math.min(r2(discount), sub);
  const taxable = r2(sub - disc);
  let vat = 0, total = taxable;
  if (vatOn && vatPercent > 0) {
    if (inclusive) vat = r2(taxable - taxable / (1 + vatPercent / 100));
    else { vat = r2((taxable * vatPercent) / 100); total = r2(taxable + vat); }
  }
  return { labour, parts: partsSum, labourBase, partsBase, sub, discount: disc, vat, total };
}

// ---------- read + validate the body of a save
async function readBody(db, b) {
  const regNo = clean(b?.regNo)?.toUpperCase().slice(0, 20);
  if (!regNo) throw fail(400, "Enter the vehicle no.");
  let customerId = null, vehicleId = null, newCustomer = null;
  if (b?.customerId !== undefined && b?.customerId !== null && b?.customerId !== "") {
    customerId = toInt(b.customerId);
    if (!Number.isInteger(customerId) || !(await db.query("SELECT 1 FROM customer WHERE id = $1", [customerId])).rowCount) throw fail(400, "Customer not found");
    vehicleId = (await db.query("SELECT id FROM customer_vehicle WHERE customer_id = $1 AND regexp_replace(lower(reg_no), '[\\s-]', '', 'g') = regexp_replace(lower($2), '[\\s-]', '', 'g') ORDER BY id LIMIT 1", [customerId, regNo])).rows[0]?.id ?? null;
  } else if (b?.newCustomer) {
    // a NEW customer: only the name, the phone and the vehicle are needed now; he is registered in CRM when the job is made
    const name = clean(b.newCustomer.name)?.slice(0, 120), phone = normPhone(b.newCustomer.phone);
    if (!name || name.length < 2) throw fail(400, "Enter the customer name");
    if (!phone) throw fail(400, "Contact number must be 10 or 11 digits");
    const dup = (await db.query("SELECT customer_name FROM customer WHERE contact_number = $1 OR alt_contact_number = $1 ORDER BY id LIMIT 1", [phone])).rows[0];
    if (dup) throw fail(409, `A customer with this phone number is already registered (${dup.customer_name}). Search and select him instead of adding a new customer.`);
    newCustomer = { name, phone, vehicleType: clean(b.newCustomer.vehicleType)?.slice(0, 80) || null };
  } else throw fail(400, "Select the customer or add a new customer");
  const departmentId = toInt(b?.departmentId);
  if (!Number.isInteger(departmentId)) throw fail(400, "Select the department");
  if (!(await db.query("SELECT 1 FROM department WHERE id = $1", [departmentId])).rowCount) throw fail(400, "Department not found");
  let consultantId = null;
  if (b?.consultantId !== undefined && b?.consultantId !== null && b?.consultantId !== "") {
    consultantId = toInt(b.consultantId);
    if (!Number.isInteger(consultantId) || !(await db.query("SELECT 1 FROM admin_user WHERE id = $1 AND role_id = 2 AND lower(status) = 'active'", [consultantId])).rowCount) throw fail(400, "Invalid consultant");
  }
  const validUntil = isDate(b?.validUntil) ? b.validUntil : addDays(todayColombo(), VALID_DAYS);
  const adj = (x, label) => { const m = x?.markupPercent === undefined || x?.markupPercent === null || x?.markupPercent === "" ? 0 : Number(x.markupPercent); if (!(m >= 0) || m > 100) throw fail(400, `${label}: price adjustment must be between 0 and 100 %`); return Math.round(m * 100) / 100; };
  let mileageKm = null;
  if (b?.mileageKm !== undefined && b?.mileageKm !== null && String(b.mileageKm).trim() !== "") {
    mileageKm = toInt(String(b.mileageKm).replace(/,/g, ""));
    if (!Number.isInteger(mileageKm) || mileageKm < 0 || mileageKm > 9999999) throw fail(400, "Invalid mileage");
  }
  const discount = Number(b?.discount) || 0;
  if (!(discount >= 0) || discount > 999999999) throw fail(400, "Invalid discount");
  const repairs = (Array.isArray(b?.repairs) ? b.repairs : []).slice(0, 100).map((x, i) => {
    const description = clean(x?.description)?.slice(0, 200);
    const qty = toInt(x?.qty ?? 1), price = Number(x?.unitPrice ?? 0);
    if (!description) throw fail(400, `Repair ${i + 1}: enter the description`);
    if (!Number.isInteger(qty) || qty < 1 || qty > 9999) throw fail(400, `Repair ${i + 1}: quantity must be 1 or more`);
    if (!(price >= 0) || price > 99999999) throw fail(400, `Repair ${i + 1}: invalid price`);
    return { description, repair_type: clean(x?.repairType)?.slice(0, 60) || null, qty, unit_price: r2(price), markup_percent: adj(x, `Repair ${i + 1}`) };
  });
  const parts = (Array.isArray(b?.parts) ? b.parts : []).slice(0, 200).map((x, i) => {
    const name = clean(x?.name)?.slice(0, 200);
    const qty = Number(x?.qty ?? 1), price = Number(x?.unitPrice ?? 0), partId = toInt(x?.partId);
    if (!name) throw fail(400, `Spare part ${i + 1}: enter the name`);
    if (!(qty > 0) || qty > 99999) throw fail(400, `Spare part ${i + 1}: quantity must be more than 0`);
    if (!(price >= 0) || price > 99999999) throw fail(400, `Spare part ${i + 1}: invalid price`);
    return { part_id: Number.isInteger(partId) ? partId : null, name, brand: clean(x?.brand)?.slice(0, 80) || null, quality: clean(x?.quality)?.slice(0, 40) || null, qty: Math.round(qty * 1000) / 1000, unit_price: r2(price), markup_percent: adj(x, `Spare part ${i + 1}`) };
  });
  return { customerId, vehicleId, newCustomer, regNo, departmentId, consultantId, validUntil, matter: clean(b?.matter)?.slice(0, 1000), note: clean(b?.note)?.slice(0, 1000), partsMarkup: 0, mileageKm, discount, repairs, parts };
}
async function writeLines(db, id, repairs, parts) {
  await db.query("DELETE FROM estimate_repair WHERE estimate_id = $1", [id]);
  await db.query("DELETE FROM estimate_part WHERE estimate_id = $1", [id]);
  for (const [i, x] of repairs.entries()) await db.query("INSERT INTO estimate_repair (estimate_id, description, repair_type, qty, unit_price, markup_percent, sort_no) VALUES ($1,$2,$3,$4,$5,$6,$7)", [id, x.description, x.repair_type, x.qty, x.unit_price, x.markup_percent, i]);
  for (const [i, x] of parts.entries()) await db.query("INSERT INTO estimate_part (estimate_id, part_id, name, brand, quality, qty, unit_price, markup_percent, sort_no) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)", [id, x.part_id, x.name, x.brand, x.quality, x.qty, x.unit_price, x.markup_percent, i]);
}
async function saveTotals(db, id) {
  const e = (await db.query("SELECT discount::float AS d, vat_on, vat_percent::float AS vp, tax_inclusive FROM estimate WHERE id = $1", [id])).rows[0];
  const repairs = (await db.query("SELECT qty, unit_price::float AS unit_price, markup_percent::float AS markup_percent FROM estimate_repair WHERE estimate_id = $1", [id])).rows;
  const parts = (await db.query("SELECT qty::float AS qty, unit_price::float AS unit_price, markup_percent::float AS markup_percent FROM estimate_part WHERE estimate_id = $1", [id])).rows;
  const t = totalsOf(repairs, parts, { discount: e.d, vatOn: e.vat_on, vatPercent: e.vp, inclusive: e.tax_inclusive });
  await db.query("UPDATE estimate SET labour_total = $2, parts_total = $3, discount = $4, vat_amount = $5, total = $6 WHERE id = $1", [id, t.labour, t.parts, t.discount, t.vat, t.total]);
  return t;
}

// ---------- one estimate in full
async function detail(db, id) {
  const r = await db.query(
    `SELECT e.id, e.estimate_no AS "estimateNo", ${EFFECTIVE} AS status, e.status AS "rawStatus", e.customer_id AS "customerId", COALESCE(c.customer_name, e.new_customer_name) AS "customerName", COALESCE(c.contact_number, e.new_contact) AS "contactNumber", (e.customer_id IS NULL) AS "newCustomer",
            e.vehicle_id AS "vehicleId", e.reg_no AS "regNo", COALESCE(v.vehicle_type, e.new_vehicle_type) AS "vehicleType", e.department_id AS "departmentId", d.name AS department,
            e.consultant_id AS "consultantId", TRIM(COALESCE(u.first_name,'') || ' ' || COALESCE(u.last_name,'')) AS consultant,
            e.mileage_km AS "mileageKm", e.valid_until::text AS "validUntil", e.matter, e.note, e.parts_markup::float AS "partsMarkup", e.discount::float AS discount,
            e.vat_on AS "vatOn", e.vat_percent::float AS "vatPercent", e.tax_inclusive AS "taxInclusive",
            e.labour_total::float AS "labourTotal", e.parts_total::float AS "partsTotal", e.vat_amount::float AS "vatAmount", e.total::float AS total,
            e.job_id AS "jobId", j.job_no AS "jobNo", e.created_at AS "createdAt", e.updated_at AS "updatedAt", e.sent_at AS "sentAt", e.approved_at AS "approvedAt", e.rejected_reason AS "rejectedReason"
       FROM estimate e LEFT JOIN customer c ON c.id = e.customer_id LEFT JOIN customer_vehicle v ON v.id = e.vehicle_id LEFT JOIN department d ON d.id = e.department_id
       LEFT JOIN admin_user u ON u.id = e.consultant_id LEFT JOIN job j ON j.id = e.job_id WHERE e.id = $1`, [id]);
  if (!r.rowCount) return null;
  const [rep, par] = await Promise.all([
    db.query(`SELECT id, description, repair_type AS "repairType", qty, unit_price::float AS "unitPrice", markup_percent::float AS "markupPercent" FROM estimate_repair WHERE estimate_id = $1 ORDER BY sort_no, id`, [id]),
    db.query(`SELECT id, part_id AS "partId", name, brand, quality, qty::float AS qty, unit_price::float AS "unitPrice", markup_percent::float AS "markupPercent" FROM estimate_part WHERE estimate_id = $1 ORDER BY sort_no, id`, [id]),
  ]);
  return { ...r.rows[0], repairs: rep.rows, parts: par.rows };
}

const wrap = (fn) => async (req, res) => {
  try { await ensureTables(); await fn(req, res); }
  catch (e) {
    if (e.expose) return res.status(e.status || 400).json({ message: e.message });
    console.error("estimate:", e.code, e.message, e.where || ""); return res.status(500).json({ message: "Server error" });
  }
};

// ================= GET /estimate/public/estimate-data/:token   (NO login - the long random token is the key)
// { html, jobNo } for the website page /estimate/<token>?p=/estimate (the link in the SMS; the same page the Customer Approval estimate uses). The letterhead is put around the document here.
router.get("/public/estimate-data/:token", async (req, res) => {
  try {
    await ensureTables();
    const token = clean(req.params.token);
    if (!token || !/^[a-f0-9]{16,64}$/.test(token)) return res.status(404).json({ message: "This estimate could not be found." });
    const r = await pool.query("SELECT estimate_no, public_html FROM estimate WHERE public_token = $1", [token]);
    const html = r.rows[0]?.public_html;
    if (!html) return res.status(404).json({ message: "This estimate could not be found." });
    const css = (html.match(/<style[^>]*>([\s\S]*?)<\/style>/i) || [])[1] || "";
    const inner = ((html.match(/<div class="page">([\s\S]*)<\/div>\s*<\/div>\s*<\/body>/i) || [])[1]) || (html.match(/<body[^>]*>([\s\S]*)<\/body>/i) || [])[1] || html;
    const bg = LETTERHEAD_BG;
    const esc = (v) => String(v ?? "").replace(/[&<>"']/g, (ch) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[ch]));
    res.set("X-Robots-Tag", "noindex");
    res.set("Cache-Control", "private, no-store");
    return res.json({ jobNo: r.rows[0].estimate_no, html: `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Estimate ${esc(r.rows[0].estimate_no)}</title><style>${css}
@page{size:A4;margin:0}html,body{margin:0;background:#fff;-webkit-print-color-adjust:exact;print-color-adjust:exact}
.frame{width:100%;border-collapse:collapse;table-layout:fixed}.frame>thead>tr>td,.frame>tfoot>tr>td,.frame>tbody>tr>td{border:0;padding:0;background:none}
${bg ? `.lhb{background:url(${bg}) no-repeat;width:100%;-webkit-print-color-adjust:exact;print-color-adjust:exact}.lhh{padding-top:15.9%;background-size:100% auto;background-position:top}.lhf{padding-top:4.1%;background-size:100% auto;background-position:bottom}` : ""}
.frame .page{display:block;min-height:0;max-width:none;margin:0;padding:8px 5%}
</style></head><body><table class="frame">${bg ? '<thead><tr><td><div class="lhb lhh"></div></td></tr></thead><tfoot><tr><td><div class="lhb lhf"></div></td></tr></tfoot>' : ""}<tbody><tr><td><div class="page">${inner}</div></td></tr></tbody></table></body></html>` });
  } catch (e) { console.error("public estimate:", e.code, e.message); return res.status(500).json({ message: "Server error" }); }
});

// ================= GET /estimate?q=&status=&departmentId=&from=&to=&page=&limit=
router.get("/", authenticateToken, wrap(async (req, res) => {
  const q = clean(req.query.q)?.slice(0, 60);
  const status = String(req.query.status || "ALL").toUpperCase();
  const dep = toInt(req.query.departmentId);
  const from = isDate(req.query.from) ? req.query.from : null, to = isDate(req.query.to) ? req.query.to : null;
  const limit = Math.min(Math.max(toInt(req.query.limit) || 20, 1), 100), page = Math.max(toInt(req.query.page) || 1, 1);
  const where = [], args = [];
  const add = (sql, v) => { args.push(v); where.push(sql.replace("?", `$${args.length}`)); };
  if (Number.isInteger(dep)) add("e.department_id = ?", dep);
  if (from) add(`(e.created_at AT TIME ZONE '${TZ}')::date >= ?::date`, from);
  if (to) add(`(e.created_at AT TIME ZONE '${TZ}')::date <= ?::date`, to);
  if (q) { const like = `%${q.replace(/[\\%_]/g, "\\$&")}%`; args.push(like); const p = `$${args.length}`; where.push(`(e.estimate_no ILIKE ${p} OR COALESCE(c.customer_name, e.new_customer_name) ILIKE ${p} OR COALESCE(c.contact_number, e.new_contact) ILIKE ${p} OR regexp_replace(lower(e.reg_no), '[\\s-]', '', 'g') LIKE regexp_replace(lower(${p}), '[\\s-]', '', 'g'))`); }
  const base = `FROM estimate e LEFT JOIN customer c ON c.id = e.customer_id LEFT JOIN department d ON d.id = e.department_id LEFT JOIN job j ON j.id = e.job_id`;
  const w = where.length ? `WHERE ${where.join(" AND ")}` : "";
  const counts = await pool.query(`SELECT ${EFFECTIVE} AS s, COUNT(*)::int AS n ${base} ${w} GROUP BY 1`, args);
  const by = Object.fromEntries(counts.rows.map((x) => [x.s, x.n]));
  const statusSql = ["DRAFT", "SENT", "APPROVED", "CONVERTED", "REJECTED", "EXPIRED"].includes(status) ? `${where.length ? " AND" : "WHERE"} ${EFFECTIVE} = '${status}'` : "";
  const total = await pool.query(`SELECT COUNT(*)::int AS n ${base} ${w} ${statusSql}`, args);
  const rows = await pool.query(
    `SELECT e.id, e.estimate_no AS "estimateNo", ${EFFECTIVE} AS status, (e.created_at AT TIME ZONE '${TZ}')::date::text AS date, e.reg_no AS "regNo", COALESCE(c.customer_name, e.new_customer_name) AS "customerName", (e.customer_id IS NULL) AS "newCustomer", d.name AS department,
            e.labour_total::float AS "labourTotal", e.parts_total::float AS "partsTotal", e.total::float AS total, e.valid_until::text AS "validUntil", e.job_id AS "jobId", j.job_no AS "jobNo"
       ${base} ${w} ${statusSql} ORDER BY e.id DESC LIMIT ${limit} OFFSET ${(page - 1) * limit}`, args);
  return res.json({ rows: rows.rows, total: total.rows[0].n, page, limit, counts: { ALL: counts.rows.reduce((a, x) => a + x.n, 0), DRAFT: by.DRAFT || 0, SENT: by.SENT || 0, APPROVED: by.APPROVED || 0, CONVERTED: by.CONVERTED || 0, REJECTED: by.REJECTED || 0, EXPIRED: by.EXPIRED || 0 }, permissions: await permsOf(req) });
}));

// ================= GET /estimate/suggest/repairs?q=   (earlier repair descriptions, to save typing)
router.get("/suggest/repairs", authenticateToken, wrap(async (req, res) => {
  const q = clean(req.query.q)?.slice(0, 60);
  if (!q || q.length < 2) return res.json([]);
  const r = await pool.query(
    `SELECT description, MAX(unit_price)::float AS "unitPrice" FROM (
       SELECT description, unit_price FROM estimate_repair WHERE description ILIKE $1
       UNION ALL SELECT description, COALESCE(unit_price, amount) FROM job_repair_item WHERE description ILIKE $1 AND status = 'ACTIVE') x
      GROUP BY description ORDER BY COUNT(*) DESC, description LIMIT 8`, [`%${q.replace(/[\\%_]/g, "\\$&")}%`]);
  return res.json(r.rows);
}));

// ================= GET /estimate/settings   (VAT mode shown on the page)
router.get("/settings", authenticateToken, wrap(async (req, res) => {
  // defaults for a NEW estimate: the logged-in user when he is an active consultant, and the Mechanical department
  const uid = currentUserId(req);
  const me = uid ? (await pool.query("SELECT id FROM admin_user WHERE id = $1 AND role_id = 2 AND lower(status) = 'active'", [uid])).rows[0] : null;
  const dep = (await pool.query("SELECT id FROM department WHERE lower(name) LIKE 'mechanical%' ORDER BY id LIMIT 1")).rows[0];
  return res.json({ ...(await vatSettings()), permissions: await permsOf(req), today: todayColombo(), defaultValidUntil: addDays(todayColombo(), VALID_DAYS), defaultConsultantId: me?.id ?? null, defaultDepartmentId: dep?.id ?? null });
}));

// ================= GET /estimate/:id
router.get("/:id", authenticateToken, wrap(async (req, res) => {
  const d = await detail(pool, idOf(req));
  if (!d) throw fail(404, "Estimate not found");
  return res.json({ ...d, permissions: await permsOf(req) });
}));

// ================= POST /estimate   (create)
router.post("/", authenticateToken, wrap(async (req, res) => {
  await need(req, "create", "create an estimate");
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const v = await readBody(client, req.body);
    const cfg = await vatSettings(client);
    const id = (await client.query("SELECT nextval(pg_get_serial_sequence('estimate', 'id')) AS id")).rows[0].id;
    await client.query(
      `INSERT INTO estimate (id, estimate_no, customer_id, vehicle_id, reg_no, department_id, consultant_id, valid_until, matter, note, parts_markup, discount, vat_on, vat_percent, tax_inclusive, created_by, updated_by, new_customer_name, new_contact, new_vehicle_type)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$16,$17,$18,$19)`,
      [id, noOf(id), v.customerId, v.vehicleId, v.regNo, v.departmentId, v.consultantId, v.validUntil, v.matter, v.note, v.partsMarkup, v.discount, cfg.vatDefaultOn, cfg.vatPercent, cfg.vatInclusive, currentUserId(req), v.newCustomer?.name ?? null, v.newCustomer?.phone ?? null, v.newCustomer?.vehicleType ?? null]);
    await client.query("UPDATE estimate SET mileage_km = $2 WHERE id = $1", [id, v.mileageKm]);
    await writeLines(client, id, v.repairs, v.parts);
    await saveTotals(client, id);
    await client.query("COMMIT");
    return res.status(201).json({ message: "Estimate saved", ...(await detail(pool, id)), permissions: await permsOf(req) });
  } catch (e) { try { await client.query("ROLLBACK"); } catch (_) { /* ignore */ } throw e; } finally { client.release(); }
}));

// ================= PUT /estimate/:id   (edit a DRAFT or SENT estimate)
router.put("/:id", authenticateToken, wrap(async (req, res) => {
  await need(req, "edit", "edit an estimate");
  const id = idOf(req);
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const cur = (await client.query("SELECT status FROM estimate WHERE id = $1 FOR UPDATE", [id])).rows[0];
    if (!cur) throw fail(404, "Estimate not found");
    if (!["DRAFT", "SENT"].includes(cur.status)) throw fail(409, `A ${cur.status.toLowerCase()} estimate cannot be edited. Use "Copy" to make a new one.`);
    const v = await readBody(client, req.body);
    await client.query(
      `UPDATE estimate SET customer_id=$2, vehicle_id=$3, reg_no=$4, department_id=$5, consultant_id=$6, valid_until=$7, matter=$8, note=$9, parts_markup=$10, discount=$11, updated_by=$12, updated_at=now(),
              new_customer_name=$13, new_contact=$14, new_vehicle_type=$15 WHERE id=$1`,
      [id, v.customerId, v.vehicleId, v.regNo, v.departmentId, v.consultantId, v.validUntil, v.matter, v.note, v.partsMarkup, v.discount, currentUserId(req), v.newCustomer?.name ?? null, v.newCustomer?.phone ?? null, v.newCustomer?.vehicleType ?? null]);
    await client.query("UPDATE estimate SET mileage_km = $2 WHERE id = $1", [id, v.mileageKm]);
    await writeLines(client, id, v.repairs, v.parts);
    await saveTotals(client, id);
    await client.query("COMMIT");
    return res.json({ message: "Estimate saved", ...(await detail(pool, id)), permissions: await permsOf(req) });
  } catch (e) { try { await client.query("ROLLBACK"); } catch (_) { /* ignore */ } throw e; } finally { client.release(); }
}));

// ================= DELETE /estimate/:id   (not a converted one)
router.delete("/:id", authenticateToken, wrap(async (req, res) => {
  await need(req, "remove", "delete an estimate");
  const id = idOf(req);
  const cur = (await pool.query("SELECT status FROM estimate WHERE id = $1", [id])).rows[0];
  if (!cur) throw fail(404, "Estimate not found");
  if (cur.status === "CONVERTED") throw fail(409, "This estimate has a job already, so it cannot be deleted");
  await pool.query("DELETE FROM estimate WHERE id = $1", [id]);
  return res.json({ message: "Estimate deleted" });
}));

// ================= POST /estimate/:id/copy   (a new DRAFT with the same lines, for the same or another customer later)
router.post("/:id/copy", authenticateToken, wrap(async (req, res) => {
  await need(req, "create", "create an estimate");
  const src = idOf(req);
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const s = (await client.query("SELECT * FROM estimate WHERE id = $1", [src])).rows[0];
    if (!s) throw fail(404, "Estimate not found");
    const cfg = await vatSettings(client);
    const id = (await client.query("SELECT nextval(pg_get_serial_sequence('estimate', 'id')) AS id")).rows[0].id;
    await client.query(
      `INSERT INTO estimate (id, estimate_no, customer_id, vehicle_id, reg_no, department_id, consultant_id, valid_until, matter, note, parts_markup, discount, vat_on, vat_percent, tax_inclusive, created_by, updated_by, new_customer_name, new_contact, new_vehicle_type)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$16,$17,$18,$19)`,
      [id, noOf(id), s.customer_id, s.vehicle_id, s.reg_no, s.department_id, s.consultant_id, addDays(todayColombo(), VALID_DAYS), s.matter, s.note, s.parts_markup, s.discount, cfg.vatDefaultOn, cfg.vatPercent, cfg.vatInclusive, currentUserId(req), s.new_customer_name, s.new_contact, s.new_vehicle_type]);
    await client.query("UPDATE estimate SET mileage_km = $2 WHERE id = $1", [id, s.mileage_km]);
    await client.query("INSERT INTO estimate_repair (estimate_id, description, repair_type, qty, unit_price, markup_percent, sort_no) SELECT $2, description, repair_type, qty, unit_price, markup_percent, sort_no FROM estimate_repair WHERE estimate_id = $1", [src, id]);
    await client.query("INSERT INTO estimate_part (estimate_id, part_id, name, brand, quality, qty, unit_price, markup_percent, sort_no) SELECT $2, part_id, name, brand, quality, qty, unit_price, markup_percent, sort_no FROM estimate_part WHERE estimate_id = $1", [src, id]);
    await saveTotals(client, id);
    await client.query("COMMIT");
    return res.status(201).json({ message: "Copied", ...(await detail(pool, id)), permissions: await permsOf(req) });
  } catch (e) { try { await client.query("ROLLBACK"); } catch (_) { /* ignore */ } throw e; } finally { client.release(); }
}));

// ================= POST /estimate/:id/send  { channel: "sms" | "mark" }   -> SENT
router.post("/:id/send", authenticateToken, wrap(async (req, res) => {
  await need(req, "edit", "send an estimate");
  const id = idOf(req);
  const d = await detail(pool, id);
  if (!d) throw fail(404, "Estimate not found");
  if (!["DRAFT", "SENT", "EXPIRED"].includes(d.status) || !["DRAFT", "SENT"].includes(d.rawStatus)) throw fail(409, `A ${d.status.toLowerCase()} estimate cannot be sent`);
  if (!d.repairs.length && !d.parts.length) throw fail(400, "Add at least one repair or spare part first");
  let sms = null;
  if (req.body?.channel === "sms") {
    const svc = require("../services/sms.service");
    const override = clean(req.body?.phone);
    if (override && !svc.toSriLankaNumber(override)) throw fail(400, "Enter a valid mobile number (07XXXXXXXX)");
    const to = override || d.contactNumber;
    if (!to) throw fail(400, "This customer has no phone number");
    let text = `${COMPANY}\nEstimate ${d.estimateNo} for ${d.regNo}: Rs. ${d.total.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}\nValid until ${d.validUntil}`;
    // the estimate document (built in the browser on the company letterhead) is kept behind a long random link and the link goes in the SMS
    const doc = typeof req.body?.html === "string" && req.body.html.length > 200 ? cleanDoc(req.body.html) : "";
    if (doc) {
      const token = (await pool.query("SELECT public_token FROM estimate WHERE id = $1", [id])).rows[0]?.public_token || randomBytes(24).toString("hex");
      await pool.query("UPDATE estimate SET public_token = $2, public_html = $3 WHERE id = $1", [id, token, doc]);
      const appBase = String(process.env.PUBLIC_APP_URL || req.headers.origin || "").replace(/\/+$/, "");
      const prefix = /^\/[A-Za-z0-9_\-/]*$/.test(req.baseUrl || "") ? req.baseUrl : "/estimate";   // where this API is mounted; the page uses it to find the data
      if (appBase) text += `\nView the estimate: ${appBase}/estimate/${token}?p=${prefix}`;
    }
    try {
      const out = await svc.sendSms(to, text, { kind: "estimate" });
      sms = { sent: !!out?.sent, error: out?.error || null };
    } catch (e) { sms = { sent: false, error: e.message }; }
    if (!sms.sent) throw fail(502, `The SMS could not be sent${sms.error ? `: ${sms.error}` : ""}`);
  }
  await pool.query("UPDATE estimate SET status = 'SENT', sent_at = now(), updated_by = $2, updated_at = now() WHERE id = $1", [id, currentUserId(req)]);
  return res.json({ message: sms ? "Estimate sent by SMS" : "Marked as sent", sms, ...(await detail(pool, id)), permissions: await permsOf(req) });
}));

// ================= POST /estimate/:id/approve   (the customer agreed)     POST /estimate/:id/reject { reason }
router.post("/:id/approve", authenticateToken, wrap(async (req, res) => {
  await need(req, "edit", "approve an estimate");
  const id = idOf(req);
  const d = await detail(pool, id);
  if (!d) throw fail(404, "Estimate not found");
  if (!["DRAFT", "SENT"].includes(d.rawStatus)) throw fail(409, `A ${d.rawStatus.toLowerCase()} estimate cannot be approved`);
  if (!d.repairs.length && !d.parts.length) throw fail(400, "Add at least one repair or spare part first");
  await pool.query("UPDATE estimate SET status = 'APPROVED', approved_at = now(), approved_by = $2, updated_by = $2, updated_at = now() WHERE id = $1", [id, currentUserId(req)]);
  return res.json({ message: "Estimate approved", ...(await detail(pool, id)), permissions: await permsOf(req) });
}));
router.post("/:id/reject", authenticateToken, wrap(async (req, res) => {
  await need(req, "edit", "reject an estimate");
  const id = idOf(req);
  const cur = (await pool.query("SELECT status FROM estimate WHERE id = $1", [id])).rows[0];
  if (!cur) throw fail(404, "Estimate not found");
  if (!["DRAFT", "SENT"].includes(cur.status)) throw fail(409, `A ${cur.status.toLowerCase()} estimate cannot be rejected`);
  await pool.query("UPDATE estimate SET status = 'REJECTED', rejected_reason = $2, updated_by = $3, updated_at = now() WHERE id = $1", [id, clean(req.body?.reason)?.slice(0, 300) || null, currentUserId(req)]);
  return res.json({ message: "Estimate marked as rejected", ...(await detail(pool, id)), permissions: await permsOf(req) });
}));

// ================= POST /estimate/:id/make-job  { consultantId? }
// Starts a job for the estimate's vehicle exactly like Start Job (stages 1-3 done, stage 4 open) and copies the repairs and spare parts into it.
// The department is chosen in the normal job flow (stage 4) after the vehicle evidence, as for every job.
router.post("/:id/make-job", authenticateToken, wrap(async (req, res) => {
  await need(req, "convert", "make a job from an estimate");
  const id = idOf(req);
  const userId = currentUserId(req);
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const e = (await client.query("SELECT * FROM estimate WHERE id = $1 FOR UPDATE", [id])).rows[0];
    if (!e) throw fail(404, "Estimate not found");
    if (e.status !== "APPROVED") throw fail(409, e.status === "CONVERTED" ? "A job was made from this estimate already" : "Approve the estimate first");
    // a NEW customer (not registered yet): register him now (name + phone + vehicle), or use the customer that has the same phone number already
    let customerId = e.customer_id, vehicleId = e.vehicle_id;
    if (!customerId) {
      const found = (await client.query("SELECT id FROM customer WHERE contact_number = $1 OR alt_contact_number = $1 ORDER BY id LIMIT 1", [e.new_contact])).rows[0];
      if (found) customerId = found.id;
      else {
        const newId = (await client.query("SELECT nextval(pg_get_serial_sequence('customer', 'id')) AS id")).rows[0].id;
        await client.query("INSERT INTO customer (id, erp_customer_id, customer_name, contact_number) VALUES ($1, $2, $3, $4)", [newId, `CUS-${String(newId).padStart(5, "0")}`, e.new_customer_name, e.new_contact]);
        customerId = newId;
      }
    }
    if (!vehicleId) {
      vehicleId = (await client.query(
        `INSERT INTO customer_vehicle (customer_id, reg_no, vehicle_type, customer_matter, mileage_km) VALUES ($1, $2, $3, $4, $5)
         ON CONFLICT (customer_id, reg_no) DO UPDATE SET updated_at = CURRENT_TIMESTAMP RETURNING id`, [customerId, e.reg_no, e.new_vehicle_type, e.matter, e.mileage_km])).rows[0].id;
    }
    if (customerId !== e.customer_id) await client.query("UPDATE estimate SET customer_id = $2, vehicle_id = $3 WHERE id = $1", [id, customerId, vehicleId]);
    const consultantId = Number.isInteger(toInt(req.body?.consultantId)) ? toInt(req.body.consultantId) : e.consultant_id;
    if (!consultantId || !(await client.query("SELECT 1 FROM admin_user WHERE id = $1 AND role_id = 2 AND lower(status) = 'active'", [consultantId])).rowCount) throw fail(400, "Select the consultant for the job");
    const jobId = (await client.query("SELECT nextval(pg_get_serial_sequence('job', 'id')) AS id")).rows[0].id;
    const jobNo = `JOB-${String(jobId).padStart(5, "0")}`;
    const ins = await client.query(
      `INSERT INTO job (id, job_no, customer_id, vehicle_id, consultant_id, reg_no, year_of_manufacture, mileage_km, colour, chassis_no, engine_no, tyre_size, appointment_date, appointment_time, customer_matter, appointment_department_id, sales_officer, vehicle_type, current_stage_no, status, created_by)
       SELECT $1::int, $2, v.customer_id, v.id, $3::int, v.reg_no, v.year_of_manufacture, COALESCE($10::int, v.mileage_km), v.colour, v.chassis_no, v.engine_no, v.tyre_size, v.appointment_date, v.appointment_time,
              COALESCE($6::text, v.customer_matter), COALESCE($7::int, v.appointment_department_id), v.sales_officer, v.vehicle_type, $4::int, 'IN_PROGRESS', $8::int
         FROM customer_vehicle v WHERE v.id = $5::int AND v.customer_id = $9::int`,
      [jobId, jobNo, consultantId, INITIAL_COMPLETED_STAGES + 1, vehicleId, e.matter, e.department_id, userId, customerId, e.mileage_km]);
    if (!ins.rowCount) throw fail(409, "The vehicle was not found for this customer");
    await client.query(
      `INSERT INTO job_stage (job_id, stage_no, status, started_at, completed_at, completed_by)
       SELECT $1::int, stage_no, CASE WHEN stage_no <= $2::int THEN 'COMPLETED' WHEN stage_no = $2::int + 1 THEN 'IN_PROGRESS' ELSE 'PENDING' END,
              CASE WHEN stage_no <= $2::int + 1 THEN CURRENT_TIMESTAMP END, CASE WHEN stage_no <= $2::int THEN CURRENT_TIMESTAMP END, CASE WHEN stage_no <= $2::int THEN $3::int END
         FROM job_stage_master`, [jobId, INITIAL_COMPLETED_STAGES, userId]);
    // repairs: one row per estimate line. The job has no adjustment % for repairs, so the adjustment is included in the amount / unit price. Spare parts: the adjustment % travels with every line.
    await client.query(
      `INSERT INTO job_repair_item (job_id, description, repair_type, amount, qty, unit_price, is_manual, created_by)
       SELECT $2, description, repair_type, ROUND(qty * unit_price * (1 + markup_percent / 100), 2), qty, ROUND(unit_price * (1 + markup_percent / 100), 2), true, $3 FROM estimate_repair WHERE estimate_id = $1 ORDER BY sort_no, id`, [id, jobId, userId]);
    await client.query(
      `INSERT INTO job_spare_part (job_id, part_id, name, brand, quality, qty, unit_price, price_source, stock_status, markup_percent, created_by)
       SELECT $2, part_id, name, brand, quality, qty, unit_price, CASE WHEN part_id IS NULL THEN 'MANUAL' ELSE 'CATALOG' END, 'UNKNOWN', NULLIF(markup_percent, 0), $3 FROM estimate_part WHERE estimate_id = $1 ORDER BY sort_no, id`,
      [id, jobId, userId]);
    await client.query("UPDATE estimate SET status = 'CONVERTED', job_id = $2, updated_by = $3, updated_at = now() WHERE id = $1", [id, jobId, userId]);
    await client.query("COMMIT");
    return res.status(201).json({ message: `Job ${jobNo} started`, job: { id: jobId, jobNo }, ...(await detail(pool, id)), permissions: await permsOf(req) });
  } catch (e) { try { await client.query("ROLLBACK"); } catch (_) { /* ignore */ } throw e; } finally { client.release(); }
}));

module.exports = router;