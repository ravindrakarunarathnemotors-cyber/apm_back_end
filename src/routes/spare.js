const express = require("express");
const authenticateToken = require("../middleware/authMiddleware");
const pool = require("../config/db");
const dayjs = require('dayjs');
const utc = require('dayjs/plugin/utc');
const timezone = require('dayjs/plugin/timezone');
const { randomBytes } = require("node:crypto");
const { sendSms } = require("../services/sms.service"); 

dayjs.extend(utc);
dayjs.extend(timezone);


const router = express.Router();
pool.query("ALTER TABLE job_spare_part ADD COLUMN IF NOT EXISTS extra_scope_id integer, ADD COLUMN IF NOT EXISTS extra_item_id text").catch(() => {});
pool.query("ALTER TABLE job_spare_quote ADD COLUMN IF NOT EXISTS qty numeric(12,2) NOT NULL DEFAULT 1").catch(() => {});   // how many of the item are needed (quotation request)
pool.query("ALTER TABLE job_spare_quote ADD COLUMN IF NOT EXISTS extra_scope_id integer, ADD COLUMN IF NOT EXISTS extra_item_id text").catch(() => {});   // lines of the Extra Job Scope carry extra_scope_id; this stage shows only its own lines

// ---- notification for the Inventory & Spare Parts team ----
// Everybody whose role has the "Inventory & Spare Parts" menu privilege gets a bell notification + a push (push.routes.js -> sendPushToUser).
// The menu row is found by its name / route (contains "inventory"); to pin it down put the menu id(s) in .env:  INVENTORY_MENU_IDS=57,58
let sendPushToUser = null;
{
  // the push file is found by name (push.routes / push / pushRoutes ...) in this folder, then any push*.js here that exports sendPushToUser
  const fs = require("node:fs");
  const path = require("node:path");
  const names = ["push.routes", "push", "pushRoutes", "push.route", "push_routes", "push.js", "notification.routes", "notifications"];
  let found = names.map((n) => `./${n}`);
  try { found = found.concat(fs.readdirSync(__dirname).filter((x) => /^push.*\.js$/i.test(x) && x !== path.basename(__filename)).map((x) => `./${x}`)); } catch (_) { /* ignore */ }
  for (const p of found) {
    try { const m = require(p); if (typeof m?.sendPushToUser === "function") { sendPushToUser = m.sendPushToUser; break; } }
    catch (e) { if (e.code !== "MODULE_NOT_FOUND" || !String(e.message).includes(p.replace("./", ""))) console.error(`push file ${p}:`, e.message); }
  }
}
async function notifyInventory(job, nParts, nQuotes, exceptUserId) {
  try {
    if (!sendPushToUser) { console.error("inventory notification: the push file (the one that exports sendPushToUser) was not found in this folder (no notification sent). Put its file name in the require list at the top of spare_parts.routes.js."); return; }
    const envIds = String(process.env.INVENTORY_MENU_IDS || "").split(",").map((x) => x.trim()).filter((x) => /^\d+$/.test(x) && Number(x) > 0).map(Number); // empty .env value = look the menu up by name
    const menu = envIds.length
      ? await pool.query("SELECT id, route FROM admin_uimenudata WHERE id = ANY($1::int[])", [envIds])
      : await pool.query(`SELECT id, route FROM admin_uimenudata WHERE status <> 'permission' AND (name ILIKE '%inventory%' OR route ILIKE '%inventory%') ORDER BY (route IS NULL OR route IN ('#', '')), id`);
    if (menu.rowCount === 0) { console.error("inventory notification: no menu row found for Inventory & Spare Parts (set INVENTORY_MENU_IDS in .env)"); return; }
    const ids = menu.rows.map((m) => m.id);
    const base = process.env.INVENTORY_PUSH_URL || menu.rows.find((m) => m.route && m.route !== "#")?.route || "/";
    const url = `${base}${base.includes("?") ? "&" : "?"}tab=jobcards&job=${job.id}`; // opens Inventory -> Job Cards -> Spare part orders with this job expanded
    const users = await pool.query(
      `SELECT DISTINCT u.id FROM admin_user u JOIN admin_role r ON r.id = u.role_id
        WHERE r.privileges::text[] && $1::text[] AND COALESCE(r.status, 'active') = 'active'`, [ids.map(String)]); // privileges is a text[] column
    console.log(`inventory notification: job ${job.jobNo} -> ${users.rowCount} user(s) with the Inventory privilege (menu ${ids.join(",")}), url ${url}`);
    const what = [nParts > 0 ? `${nParts} part${nParts === 1 ? "" : "s"}` : "", nQuotes > 0 ? `${nQuotes} quotation request${nQuotes === 1 ? "" : "s"}` : ""].filter(Boolean).join(" + ") || "spare parts";
    // everybody with the Inventory & Spare Parts privilege gets it (the user who pressed Upload too, if he has the privilege)
    for (const u of users.rows) {
      await sendPushToUser(u.id, { title: "Spare part request", body: `${job.jobNo} · ${job.regNo}: ${what} (${job.departmentName || "-"})`, url });
    }
  } catch (e) { console.error("inventory notification:", e.message); }
}

const clean = (v) => {
  if (v === undefined || v === null) return null;
  const s = String(v).trim();
  return s === "" ? null : s;
};
const toInt = (v) => {
  const s = clean(v);
  if (s === null) return null;
  const n = Number(s);
  return Number.isInteger(n) ? n : NaN;
};
const toMoney = (v) => {
  const n = Number(v ?? 0);
  return Number.isFinite(n) && n >= 0 && n <= 999999999 ? Math.round(n * 100) / 100 : NaN;
};
const currentUserId = (req) => {
  const n = Number(req.user?.user_id ?? req.user?.id);
  return Number.isInteger(n) ? n : null;
};
const STOCK = ["IN_STOCK", "OUT_OF_STOCK", "UNKNOWN"];

// The spare parts are completed when the Vehicle Job Inspection is signed. After that only these roles can change them
// (while the job is still open): the same roles that may update a signed inspection (EDIT_AFTER_SIGN_ROLE_IDS of the job inspection routes, keep them the same).
const EDIT_AFTER_SIGN_ROLE_IDS = [1];
async function hasEditRole(req) {
  const uid = currentUserId(req);
  if (!uid || EDIT_AFTER_SIGN_ROLE_IDS.length === 0) return false;
  const r = await pool.query("SELECT role_id FROM admin_user WHERE id = $1", [uid]);
  return r.rowCount > 0 && EDIT_AFTER_SIGN_ROLE_IDS.includes(Number(r.rows[0].role_id));
}

// Quantities can have decimals (1.5 L of oil) for items measured in litres, kg, metres ... : job_spare_part.qty becomes a decimal number (once) and
// the unit of the item (from the Item master) is kept on the line. Items counted in pieces (Nos, Set, Pair, Box ...) stay whole numbers.
pool.query("ALTER TABLE job_spare_part ADD COLUMN IF NOT EXISTS unit varchar(20)").then(async () => {
  const t = await pool.query("SELECT data_type FROM information_schema.columns WHERE table_name = 'job_spare_part' AND column_name = 'qty' AND table_schema = current_schema()");
  if (t.rows[0] && t.rows[0].data_type !== "double precision" && t.rows[0].data_type !== "numeric") {
    await pool.query("ALTER TABLE job_spare_part ALTER COLUMN qty TYPE double precision");
    console.log("job_spare_part.qty is now a decimal number");
  }
  await pool.query("ALTER TABLE job_spare_part DROP CONSTRAINT IF EXISTS chk_job_spare_part_qty");
  await pool.query("ALTER TABLE job_spare_part ADD CONSTRAINT chk_job_spare_part_qty CHECK (qty > 0)");
}).catch((e) => console.error("job_spare_part decimal quantity setup:", e.message));
const WHOLE_UNITS = ["nos", "no", "pcs", "pc", "piece", "pieces", "set", "sets", "pair", "pairs", "box", "boxes", "each", "unit", "units"];
const wholeUnit = (u) => WHOLE_UNITS.includes(String(u || "").trim().toLowerCase());      // no unit (a manual line) = decimals allowed
// a quantity: up to 2 decimals (the stock is kept with 2 decimals) for measured items, a whole number for pieces
const toQty = (v, unit) => {
  const n = Number(clean(v) ?? 1);
  if (!Number.isFinite(n)) return NaN;
  const q = Math.round(n * 100) / 100;
  if (!(q > 0 && q <= 9999)) return NaN;
  if (wholeUnit(unit) && !Number.isInteger(q)) return NaN;
  return q;
};

async function loadJob(db, jobId) {
  const r = await db.query(
    `SELECT j.id, j.job_no AS "jobNo", j.reg_no AS "regNo", j.status, j.current_stage_no AS "stageNo",
            j.department_id AS "departmentId", d.name AS "departmentName",
            COALESCE(d.has_spare_parts, false) AS "hasSpareParts", d.spare_parts_stage_no AS "spareStageNo",
            COALESCE(d.has_job_inspection, false) AS "hasJobInspection", d.job_inspection_stage_no AS "inspectionStageNo",
            c.customer_name AS "customerName"
     FROM job j JOIN customer c ON c.id = j.customer_id LEFT JOIN department d ON d.id = j.department_id WHERE j.id = $1`, [jobId]);
  return r.rows[0] || null;
}
// The spare parts are now recorded inside the Vehicle Job Inspection window, so they can be added already while the inspection stage
// (the stage right before the spare parts stage) is open. Signing the inspection completes the spare parts stage as well.
const reached = (job) => job.status === "IN_PROGRESS" && job.hasSpareParts
  && (job.stageNo >= job.spareStageNo || (job.hasJobInspection && job.stageNo === job.inspectionStageNo && job.inspectionStageNo + 1 === job.spareStageNo));

pool.query("ALTER TABLE job_spare_part ADD COLUMN IF NOT EXISTS markup_percent numeric(6,2)").catch(() => {});   // price adjustment of THIS part (NULL = the job's spare parts adjustment)
const ITEM_SELECT = `SELECT id, part_id AS "partId", name, brand, quality, qty::float AS qty, unit, (unit IS NULL OR lower(btrim(unit)) <> ALL ($WHOLE::text[])) AS "decimalQty", unit_price::float AS "unitPrice", price_source AS "priceSource",
                            stock_status AS "stockStatus", note, COALESCE(warranty_claim, false) AS "warrantyClaim", markup_percent::float AS "markupPercent" FROM job_spare_part`;
const QUOTE_SELECT = `SELECT id, photo_url AS "photoUrl", description, qty::float AS qty, status, quoted_price::float AS "quotedPrice", quoted_note AS "quotedNote", quoted_at AS "quotedAt" FROM job_spare_quote`;

async function options(db) {
  const r = await db.query("SELECT kind, name FROM spare_part_option WHERE is_active ORDER BY kind, sort_order, id");
  return { brands: r.rows.filter((x) => x.kind === "BRAND").map((x) => x.name), qualities: r.rows.filter((x) => x.kind === "QUALITY").map((x) => x.name) };
}
async function listState(db, jobId) {
  const [items, quotes, head] = await Promise.all([
    db.query(`${ITEM_SELECT} WHERE job_id = $1 AND extra_scope_id IS NULL ORDER BY id`.replace("$WHOLE", "$2"), [jobId, WHOLE_UNITS]),
    db.query(`${QUOTE_SELECT} WHERE job_id = $1 AND extra_scope_id IS NULL ORDER BY id`, [jobId]),
    db.query(`SELECT no_parts_needed AS "noParts", link_token AS "linkToken", link_sent_at AS "linkSentAt", logistics_updated_at AS "logisticsUpdatedAt", completed_at AS "completedAt", updated_at AS "updatedAt" FROM job_spare_parts WHERE job_id = $1`, [jobId]),
  ]);
  const total = items.rows.filter((r) => !r.warrantyClaim).reduce((s, r) => s + r.qty * r.unitPrice, 0)
    + quotes.rows.filter((q) => q.quotedPrice != null).reduce((s, q) => s + q.quotedPrice, 0);
  const header = head.rows[0] || { noParts: false, linkToken: null, linkSentAt: null, logisticsUpdatedAt: null, completedAt: null, updatedAt: null };
  // "Upload to ERP System" is needed only when there is something to send: never uploaded, new quotation requests, or anything changed after the last upload
  const hasContent = items.rows.length > 0 || quotes.rows.length > 0;
  header.needsUpload = hasContent && (!header.linkSentAt || quotes.rows.some((q) => q.status === "REQUESTED") || (header.updatedAt && new Date(header.updatedAt) > new Date(header.linkSentAt)));
  return { items: items.rows, quotes: quotes.rows, header, markupOptions: await markupOptions(db), totalSparePartsValue: Math.round(total * 100) / 100 };
}

// "Root cause / Labour work list" shown from the previous related stage (Job Inspection for Mechanical, else the complaint)
async function previousStage(db, jobId) {
  const [items, repairs, concerns] = await Promise.all([
    db.query("SELECT kind, description FROM job_inspection_item WHERE job_id = $1 ORDER BY kind, sort_order, id", [jobId]).catch(() => ({ rows: [] })),
    db.query("SELECT description, repair_type AS \"repairType\", amount::float AS amount, COALESCE(qty, 1) AS qty, COALESCE(unit_price, amount / GREATEST(COALESCE(qty, 1), 1))::float AS \"unitPrice\", COALESCE(warranty_claim, false) AS \"warrantyClaim\" FROM job_repair_item WHERE job_id = $1 AND status = 'ACTIVE' ORDER BY id", [jobId]).catch(() => ({ rows: [] })),
    db.query(`SELECT jc.complaint, o.concern_level AS level, o.option_name AS name FROM job_complaint jc LEFT JOIN job_complaint_option o ON o.job_complaint_id = jc.id WHERE jc.job_id = $1 ORDER BY o.id`, [jobId]),
  ]);
  const of = (k) => items.rows.filter((r) => r.kind === k).map((r) => r.description);
  return {
    rootCauses: of("ROOT_CAUSE"), identifiedFaults: of("IDENTIFIED_FAULT"), labourList: repairs.rows,
    complaint: concerns.rows[0]?.complaint || "", concerns: concerns.rows.filter((r) => r.name).map((r) => ({ level: r.level, name: r.name })),
  };
}

// GET /jobs/:id/spare-parts   (any logged-in user can read it: other departments, Logistic & Stock ...)
router.get("/jobs/:id/spare-parts", authenticateToken, async (req, res) => {
  const jobId = toInt(req.params.id);
  if (!Number.isInteger(jobId)) return res.status(400).json({ message: "Invalid job" });
  try {
    const job = await loadJob(pool, jobId);
    if (!job) return res.status(404).json({ message: "Job not found" });
    if (!job.hasSpareParts) return res.status(409).json({ message: `Spare parts are not used in the ${job.departmentName || "selected"} department` });
    const [state, prev, opts] = await Promise.all([listState(pool, jobId), previousStage(pool, jobId), options(pool)]);
    return res.json({ job, ...state, previous: prev, options: opts, reached: reached(job), canRecord: reached(job) && (!state.header.completedAt || await hasEditRole(req)) });
  } catch (e) {
    console.error("load spare parts:", e.code, e.message);
    return res.status(500).json({ message: "Server error" });
  }
});

// ---- guard for the writing routes ----
async function guard(req, res) {
  const jobId = toInt(req.params.id);
  if (!Number.isInteger(jobId)) { res.status(400).json({ message: "Invalid job" }); return null; }
  const job = await loadJob(pool, jobId);
  if (!job) { res.status(404).json({ message: "Job not found" }); return null; }
  if (!reached(job)) { res.status(409).json({ message: "This job is not ready for the spare parts stage" }); return null; }
  const h = await pool.query("SELECT completed_at FROM job_spare_parts WHERE job_id = $1", [jobId]);
  if (h.rows[0]?.completed_at && !(await hasEditRole(req))) { res.status(409).json({ message: "The spare parts stage is already completed" }); return null; }
  await pool.query("INSERT INTO job_spare_parts (job_id, saved_by) VALUES ($1, $2) ON CONFLICT (job_id) DO NOTHING", [jobId, currentUserId(req)]);
  await pool.query("UPDATE job_spare_parts SET updated_at = CURRENT_TIMESTAMP WHERE job_id = $1", [jobId]); // every change marks the list as "not uploaded yet"
  return { job, jobId };
}
const reply = async (res, jobId, status = 200) => res.status(status).json(await listState(pool, jobId));

// POST /jobs/:id/spare-parts/items   { partId }  or  { name, brand, quality, qty, unitPrice }
router.post("/jobs/:id/spare-parts/items", authenticateToken, async (req, res) => {
  try {
    const g = await guard(req, res); if (!g) return;
    const b = req.body || {};
    const uid = currentUserId(req);
    const partId = toInt(b.partId);
    if (b.partId !== undefined && b.partId !== null && b.partId !== "") {
      const p = await pool.query("SELECT id, name, brand, quality, price::float AS price, stock_qty, unit FROM spare_part WHERE id = $1 AND is_active", [partId]);
      if (p.rowCount === 0) return res.status(404).json({ message: "Spare part not found" });
      const x = p.rows[0];
      const qty = toQty(b.qty ?? 1, x.unit);
      if (Number.isNaN(qty)) return res.status(400).json({ message: wholeUnit(x.unit) ? "Enter a whole number quantity" : "Enter a valid quantity" });
      await pool.query(
        `INSERT INTO job_spare_part (job_id, part_id, name, brand, quality, qty, unit, unit_price, price_source, stock_status, created_by) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, 'CATALOG', $9, $10)`,
        [g.jobId, x.id, x.name, x.brand, x.quality, qty, x.unit || null, x.price, x.stock_qty > 0 ? "IN_STOCK" : "OUT_OF_STOCK", uid]);
    } else {
      const qty = toQty(b.qty ?? 1, null);
      if (Number.isNaN(qty)) return res.status(400).json({ message: "Enter a valid quantity" });
      const name = clean(b.name), price = toMoney(b.unitPrice);
      if (!name || name.length > 200) return res.status(400).json({ message: "Enter the spare part name" });
      if (Number.isNaN(price)) return res.status(400).json({ message: "Enter a valid price" });
      await pool.query(
        `INSERT INTO job_spare_part (job_id, name, brand, quality, qty, unit_price, price_source, stock_status, created_by) VALUES ($1, $2, $3, $4, $5, $6, 'MANUAL', 'UNKNOWN', $7)`,
        [g.jobId, name, clean(b.brand)?.slice(0, 60) || null, clean(b.quality)?.slice(0, 60) || null, qty, price, uid]);
    }
    return reply(res, g.jobId, 201);
  } catch (e) { console.error("add spare part:", e.code, e.message); return res.status(500).json({ message: "Server error" }); }
});

// PUT /jobs/:id/spare-parts/items/:itemId   { qty?, unitPrice?, brand?, name? }   -> "Update spare parts price manually"
// PUT /jobs/:id/spare-parts/items/:itemId/markup   { percent }   -> price adjustment of ONE spare part (null = follow the job's spare parts adjustment)
async function markupOptions(db) {
  try {
    const r = await db.query("SELECT value FROM app_setting WHERE group_key = 'pricing' AND key = 'adjustmentOptions'");
    const v = r.rows[0]?.value;
    if (Array.isArray(v)) { const l = v.map(Number).filter((x) => Number.isFinite(x) && x >= 0 && x <= 50); return [...new Set([0, ...l])].sort((a, b) => a - b); }
  } catch (_) { /* no settings table yet */ }
  return [0, 2, 5, 8, 10, 12];
}
router.put("/jobs/:id/spare-parts/items/:itemId/markup", authenticateToken, async (req, res) => {
  const itemId = toInt(req.params.itemId);
  if (!Number.isInteger(itemId)) return res.status(400).json({ message: "Invalid item" });
  const raw = req.body?.percent;
  const same = raw === null || raw === "same" || raw === undefined;
  const percent = same ? null : Number(raw);
  if (!same && (!Number.isFinite(percent) || percent < 0 || percent > 50)) return res.status(400).json({ message: "Select the price adjustment from the list" });
  try {
    const g = await guard(req, res); if (!g) return;
    const opts = await markupOptions(pool);
    const cur = (await pool.query("SELECT markup_percent::float AS p FROM job_spare_part WHERE id = $1 AND job_id = $2", [itemId, g.jobId])).rows[0];
    if (!cur) return res.status(404).json({ message: "Spare part not found" });
    if (!same && !opts.includes(percent) && percent !== cur.p) return res.status(400).json({ message: `Select one of: ${opts.map((x) => (x === 0 ? "None" : `${x}%`)).join(", ")}` });
    await pool.query("UPDATE job_spare_part SET markup_percent = $3, updated_at = CURRENT_TIMESTAMP WHERE id = $1 AND job_id = $2", [itemId, g.jobId, percent]);
    return reply(res, g.jobId);
  } catch (e) { console.error("set part markup:", e.code, e.message); return res.status(500).json({ message: "Server error" }); }
});

router.put("/jobs/:id/spare-parts/items/:itemId", authenticateToken, async (req, res) => {
  const itemId = toInt(req.params.itemId);
  if (!Number.isInteger(itemId)) return res.status(400).json({ message: "Invalid item" });
  try {
    const g = await guard(req, res); if (!g) return;
    const b = req.body || {};
    const cur = await pool.query("SELECT qty::float AS qty, unit, unit_price::float AS price, brand, name, (reserved_qty + issued_qty - returned_qty)::float AS held FROM job_spare_part WHERE id = $1 AND job_id = $2", [itemId, g.jobId]);
    if (cur.rowCount === 0) return res.status(404).json({ message: "Spare part not found" });
    const qty = b.qty === undefined ? cur.rows[0].qty : toQty(b.qty, cur.rows[0].unit);
    const price = b.unitPrice === undefined ? cur.rows[0].price : toMoney(b.unitPrice);
    if (!(qty > 0 && qty <= 9999)) return res.status(400).json({ message: wholeUnit(cur.rows[0].unit) ? "Enter a whole number quantity (this item is counted in pieces)" : "Enter a valid quantity" });
    if (qty < cur.rows[0].held) return res.status(400).json({ message: `${cur.rows[0].held} is already reserved / issued for this part. Release or return it first.` });
    if (Number.isNaN(price)) return res.status(400).json({ message: "Enter a valid price" });
    const name = b.name === undefined ? cur.rows[0].name : clean(b.name);
    if (!name || name.length > 200) return res.status(400).json({ message: "Enter the spare part name" });
    const brand = b.brand === undefined ? cur.rows[0].brand : clean(b.brand)?.slice(0, 60) || null;
    const manual = price !== cur.rows[0].price;
    await pool.query(
      `UPDATE job_spare_part SET qty = $3, unit_price = $4, brand = $5, name = $6, price_source = CASE WHEN $7 THEN 'MANUAL' ELSE price_source END, updated_at = CURRENT_TIMESTAMP WHERE id = $1 AND job_id = $2`,
      [itemId, g.jobId, qty, price, brand, name, manual]);
    return reply(res, g.jobId);
  } catch (e) { console.error("update spare part:", e.code, e.message); return res.status(500).json({ message: "Server error" }); }
});

// PATCH /jobs/:id/spare-parts/items/:itemId/warranty   { claim }   -> mark / unmark a spare part as a warranty claim (not charged)
router.patch("/jobs/:id/spare-parts/items/:itemId/warranty", authenticateToken, async (req, res) => {
  const itemId = toInt(req.params.itemId);
  if (!Number.isInteger(itemId)) return res.status(400).json({ message: "Invalid item" });
  try {
    const g = await guard(req, res); if (!g) return;
    const r = await pool.query("UPDATE job_spare_part SET warranty_claim = $3::boolean, updated_at = CURRENT_TIMESTAMP WHERE id = $1 AND job_id = $2 RETURNING id", [itemId, g.jobId, Boolean(req.body?.claim)]);
    if (r.rowCount === 0) return res.status(404).json({ message: "Spare part not found" });
    return reply(res, g.jobId);
  } catch (e) { console.error("spare part warranty:", e.code, e.message); return res.status(500).json({ message: "Server error" }); }
});

router.delete("/jobs/:id/spare-parts/items/:itemId", authenticateToken, async (req, res) => {
  const itemId = toInt(req.params.itemId);
  if (!Number.isInteger(itemId)) return res.status(400).json({ message: "Invalid item" });
  try {
    const g = await guard(req, res); if (!g) return;
    // stock rules: issued parts must be returned first; a reservation is released back to stock
    const cur = await pool.query("SELECT part_id, reserved_qty::float AS reserved, (issued_qty - returned_qty)::float AS net, reserve_location_id AS loc FROM job_spare_part WHERE id = $1 AND job_id = $2", [itemId, g.jobId]);
    if (cur.rowCount > 0) {
      const c = cur.rows[0];
      if (c.net > 0) return res.status(400).json({ message: "This part is already issued. Return it to stock first (Inventory > Spare Part Orders)." });
      if (c.reserved > 0 && c.part_id && c.loc) await pool.query("UPDATE stock_balance SET qty_reserved = GREATEST(0, qty_reserved - $3) WHERE part_id = $1 AND location_id = $2", [c.part_id, c.loc, c.reserved]);
    }
    await pool.query("DELETE FROM job_spare_part WHERE id = $1 AND job_id = $2", [itemId, g.jobId]);
    return reply(res, g.jobId);
  } catch (e) { console.error("remove spare part:", e.code, e.message); return res.status(500).json({ message: "Server error" }); }
});

// Third-party quotation requests: { photoUrl?, description, qty? }
router.post("/jobs/:id/spare-parts/quotes", authenticateToken, async (req, res) => {
  try {
    const g = await guard(req, res); if (!g) return;
    const description = clean(req.body?.description);
    if (!description || description.length > 1000) return res.status(400).json({ message: "Add a description of the item" });
    const qty = req.body?.qty == null || req.body.qty === "" ? 1 : Number(req.body.qty);
    if (!Number.isFinite(qty) || qty <= 0 || qty > 100000) return res.status(400).json({ message: "Enter a valid quantity" });
    await pool.query("INSERT INTO job_spare_quote (job_id, photo_url, description, qty, created_by) VALUES ($1, $2, $3, $4, $5)", [g.jobId, clean(req.body?.photoUrl), description, Math.round(qty * 100) / 100, currentUserId(req)]);
    return reply(res, g.jobId, 201);
  } catch (e) { console.error("add quote:", e.code, e.message); return res.status(500).json({ message: "Server error" }); }
});
router.delete("/jobs/:id/spare-parts/quotes/:qid", authenticateToken, async (req, res) => {
  const qid = toInt(req.params.qid);
  if (!Number.isInteger(qid)) return res.status(400).json({ message: "Invalid item" });
  try {
    const g = await guard(req, res); if (!g) return;
    // can be removed at any stage (requested / already sent to Logistic & Stock / quoted): it also leaves their list
    await pool.query("DELETE FROM job_spare_quote WHERE id = $1 AND job_id = $2", [qid, g.jobId]);
    return reply(res, g.jobId);
  } catch (e) { console.error("remove quote:", e.code, e.message); return res.status(500).json({ message: "Server error" }); }
});

// POST /jobs/:id/spare-parts/link -> sends the requirement + quotation requests to Inventory & Spare Parts (they appear in Inventory -> Job Cards -> Spare part orders). No SMS is sent.
router.post("/jobs/:id/spare-parts/link", authenticateToken, async (req, res) => {
  try {
    const g = await guard(req, res); if (!g) return;
    const cur = await pool.query("SELECT link_token FROM job_spare_parts WHERE job_id = $1", [g.jobId]);
    const token = cur.rows[0]?.link_token || randomBytes(24).toString("hex");
    await pool.query("UPDATE job_spare_parts SET link_token = $1, link_sent_at = CURRENT_TIMESTAMP, updated_at = CURRENT_TIMESTAMP WHERE job_id = $2", [token, g.jobId]);
    await pool.query("UPDATE job_spare_quote SET status = 'SENT' WHERE job_id = $1 AND status = 'REQUESTED'", [g.jobId]);
    const st = await listState(pool, g.jobId);
    console.log(`spare parts uploaded: job ${g.job.jobNo} (${st.items.length} parts, ${st.quotes.length} quotation requests)`);
    notifyInventory(g.job, st.items?.length || 0, (st.quotes || []).filter((q) => q.status === "SENT").length, currentUserId(req)); // fire and forget
    return res.json({ token, path: `/spare-parts/${token}`, sms: null, ...st });
  } catch (e) { console.error("spare parts link:", e.code, e.message); return res.status(500).json({ message: "Server error" }); }
});

// PUT /jobs/:id/spare-parts   { noParts }
router.put("/jobs/:id/spare-parts", authenticateToken, async (req, res) => {
  try {
    const g = await guard(req, res); if (!g) return;
    await pool.query(
      `INSERT INTO job_spare_parts (job_id, no_parts_needed, saved_by) VALUES ($1, $2, $3)
       ON CONFLICT (job_id) DO UPDATE SET no_parts_needed = EXCLUDED.no_parts_needed, updated_at = CURRENT_TIMESTAMP`,
      [g.jobId, req.body?.noParts === true, currentUserId(req)]);
    return reply(res, g.jobId);
  } catch (e) { console.error("spare parts header:", e.code, e.message); return res.status(500).json({ message: "Server error" }); }
});

// POST /jobs/:id/spare-parts/complete -> the stage is finished, the job moves on
router.post("/jobs/:id/spare-parts/complete", authenticateToken, async (req, res) => {
  const jobId = toInt(req.params.id);
  if (!Number.isInteger(jobId)) return res.status(400).json({ message: "Invalid job" });
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const job = await loadJob(client, jobId);
    if (!job) { await client.query("ROLLBACK"); return res.status(404).json({ message: "Job not found" }); }
    if (!reached(job)) { await client.query("ROLLBACK"); return res.status(409).json({ message: "This job is not ready for the spare parts stage" }); }
    if (job.stageNo < job.spareStageNo) { await client.query("ROLLBACK"); return res.status(409).json({ message: "Sign the Vehicle Job Inspection to complete the spare parts stage" }); }
    await client.query("INSERT INTO job_spare_parts (job_id, saved_by) VALUES ($1, $2) ON CONFLICT (job_id) DO NOTHING", [jobId, currentUserId(req)]);
    const h = await client.query("SELECT no_parts_needed, completed_at FROM job_spare_parts WHERE job_id = $1 FOR UPDATE", [jobId]);
    if (h.rows[0].completed_at) { await client.query("ROLLBACK"); return res.status(409).json({ message: "Already completed" }); }
    const n = await client.query("SELECT COUNT(*)::int AS n FROM job_spare_part WHERE job_id = $1 AND extra_scope_id IS NULL", [jobId]);
    if (n.rows[0].n === 0 && !h.rows[0].no_parts_needed) { await client.query("ROLLBACK"); return res.status(400).json({ message: "Add the spare parts, or tick 'No spare parts needed'" }); }
      // the parts / quotation requests must be uploaded to Inventory & Spare Parts first
      if (n.rows[0].n > 0 || (await client.query("SELECT 1 FROM job_spare_quote WHERE job_id = $1 AND extra_scope_id IS NULL LIMIT 1", [jobId])).rowCount > 0) {
        const up = await client.query(
          `SELECT (SELECT link_sent_at FROM job_spare_parts WHERE job_id = $1) IS NOT NULL AS sent,
                  EXISTS (SELECT 1 FROM job_spare_quote WHERE job_id = $1 AND status = 'REQUESTED' AND extra_scope_id IS NULL) AS "newQuotes"`, [jobId]);
        if (!up.rows[0].sent || up.rows[0].newQuotes) { await client.query("ROLLBACK"); return res.status(409).json({ message: "First upload to Inventory: press \"Upload to ERP System\" in the spare parts section, then complete the inspection." }); }
      }
    await client.query("UPDATE job_spare_parts SET completed_at = CURRENT_TIMESTAMP, updated_at = CURRENT_TIMESTAMP WHERE job_id = $1", [jobId]);
    let stageNo = job.stageNo;
    if (job.stageNo === job.spareStageNo) {
      const next = job.spareStageNo + 1;
      const uid = currentUserId(req);
      await client.query(`UPDATE job_stage SET status = 'COMPLETED', completed_at = CURRENT_TIMESTAMP, completed_by = $3 WHERE job_id = $1 AND stage_no = $2`, [jobId, job.spareStageNo, uid]);
      await client.query(`UPDATE job_stage SET status = 'IN_PROGRESS', started_at = CURRENT_TIMESTAMP WHERE job_id = $1 AND stage_no = $2`, [jobId, next]);
      await client.query("UPDATE job SET current_stage_no = $1, updated_at = CURRENT_TIMESTAMP WHERE id = $2", [next, jobId]);
      stageNo = next;
    }
    await client.query("COMMIT");
    return res.json({ message: "Spare part review completed", currentStageNo: stageNo, stageCompleted: stageNo !== job.stageNo });
  } catch (e) {
    try { await client.query("ROLLBACK"); } catch (_) { /* ignore */ }
    console.error("complete spare parts:", e.code, e.message);
    return res.status(500).json({ message: "Server error" });
  } finally { client.release(); }
});

/* ===================== spare parts master (catalog) ===================== */
// GET /spare-parts/catalog?q=&quality=&all=1
router.get("/spare-parts/catalog", authenticateToken, async (req, res) => {
  try {
    const q = clean(req.query.q), quality = clean(req.query.quality), all = req.query.all === "1";
    const asked = parseInt(req.query.limit, 10);
    const limit = all ? 200 : Number.isInteger(asked) ? Math.min(Math.max(asked, 1), 50) : 15;   // ?limit=5 -> only the first 5
    const r = await pool.query(
      `SELECT id, part_no AS "partNo", sku, oem_no AS "oemNo", name, brand, quality, price::float AS price, stock_qty AS "stockQty", is_active AS "isActive",
              image_url AS "imageUrl"
       FROM spare_part
       WHERE ($1::text IS NULL OR name ILIKE '%' || $1 || '%' OR brand ILIKE '%' || $1 || '%' OR part_no ILIKE '%' || $1 || '%'
              OR sku ILIKE '%' || $1 || '%' OR oem_no ILIKE '%' || $1 || '%' OR barcode ILIKE '%' || $1 || '%')
         AND ($2::text IS NULL OR quality = $2) AND ($3::boolean OR is_active)
       ORDER BY name, id LIMIT ${limit}`, [q, quality, all]);
    return res.json(r.rows);
  } catch (e) { console.error("catalog search:", e.code, e.message); return res.status(500).json({ message: "Server error" }); }
});
const readPart = (b) => {
  const name = clean(b?.name), quality = clean(b?.quality), price = toMoney(b?.price), stock = toInt(b?.stockQty ?? 0);
  if (!name || name.length > 200) return { error: "Enter the spare part name" };
  if (!quality) return { error: "Select the quality" };
  if (Number.isNaN(price)) return { error: "Enter a valid price" };
  if (!Number.isInteger(stock) || stock < 0) return { error: "Enter a valid stock quantity" };
  return { name, quality: quality.slice(0, 60), price, stock, brand: clean(b?.brand)?.slice(0, 60) || null, partNo: clean(b?.partNo)?.slice(0, 60) || null, isActive: b?.isActive !== false };
};
router.post("/spare-parts/catalog", authenticateToken, async (req, res) => {
  const v = readPart(req.body); if (v.error) return res.status(400).json({ message: v.error });
  try {
    // stock is managed in the Inventory module (stock ledger): new parts always start at 0, receive stock with a GRN
    await pool.query("INSERT INTO spare_part (part_no, name, brand, quality, price, stock_qty) VALUES ($1, $2, $3, $4, $5, 0)", [v.partNo, v.name, v.brand, v.quality, v.price]);
    return res.status(201).json({ message: "Added" });
  } catch (e) { console.error("add catalog:", e.code, e.message); return res.status(500).json({ message: "Server error" }); }
});
router.put("/spare-parts/catalog/:id", authenticateToken, async (req, res) => {
  const id = toInt(req.params.id); if (!Number.isInteger(id)) return res.status(400).json({ message: "Invalid part" });
  const v = readPart(req.body); if (v.error) return res.status(400).json({ message: v.error });
  try {
    const r = await pool.query("UPDATE spare_part SET part_no = $2, name = $3, brand = $4, quality = $5, price = $6, is_active = $7, updated_at = CURRENT_TIMESTAMP WHERE id = $1", [id, v.partNo, v.name, v.brand, v.quality, v.price, v.isActive]);
    if (r.rowCount === 0) return res.status(404).json({ message: "Spare part not found" });
    return res.json({ message: "Saved" });
  } catch (e) { console.error("update catalog:", e.code, e.message); return res.status(500).json({ message: "Server error" }); }
});
// POST /spare-parts/options { kind: BRAND|QUALITY, name }   -> "Need to add more option"
router.post("/spare-parts/options", authenticateToken, async (req, res) => {
  const kind = ["BRAND", "QUALITY"].includes(req.body?.kind) ? req.body.kind : null, name = clean(req.body?.name);
  if (!kind || !name || name.length > 60) return res.status(400).json({ message: "Enter the option name" });
  try {
    await pool.query("INSERT INTO spare_part_option (kind, name, sort_order) VALUES ($1, $2, COALESCE((SELECT MAX(sort_order) FROM spare_part_option WHERE kind = $1), 0) + 1) ON CONFLICT (kind, name) DO UPDATE SET is_active = true", [kind, name]);
    return res.status(201).json(await options(pool));
  } catch (e) { console.error("add option:", e.code, e.message); return res.status(500).json({ message: "Server error" }); }
});

/* ===================== public page of the Logistic & Stock department ===================== */
// GET /public/spare-parts/:token   (NO login - the long random token is the key; no customer data)
router.get("/public/spare-parts/:token", async (req, res) => {
  const token = clean(req.params.token);
  if (!token) return res.status(400).json({ message: "Invalid link" });
  try {
    const h = await pool.query(
      `SELECT s.job_id, s.logistics_updated_at AS "updatedAt", j.job_no AS "jobNo", j.reg_no AS "regNo", d.name AS "departmentName"
       FROM job_spare_parts s JOIN job j ON j.id = s.job_id LEFT JOIN department d ON d.id = j.department_id WHERE s.link_token = $1`, [token]);
    if (h.rowCount === 0) return res.status(404).json({ message: "Request not found" });
    const st = await listState(pool, h.rows[0].job_id);
    return res.json({ ...h.rows[0], job_id: undefined, items: st.items, quotes: st.quotes.filter((q) => q.status !== "REQUESTED"), totalSparePartsValue: st.totalSparePartsValue });
  } catch (e) { console.error("public spare parts:", e.code, e.message); return res.status(500).json({ message: "Server error" }); }
});
// PUT /public/spare-parts/:token   { items: [{ id, unitPrice, stockStatus, note }], quotes: [{ id, price, note }] }
router.put("/public/spare-parts/:token", async (req, res) => {
  const token = clean(req.params.token);
  if (!token) return res.status(400).json({ message: "Invalid link" });
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const h = await client.query("SELECT job_id FROM job_spare_parts WHERE link_token = $1 FOR UPDATE", [token]);
    if (h.rowCount === 0) { await client.query("ROLLBACK"); return res.status(404).json({ message: "Request not found" }); }
    const jobId = h.rows[0].job_id;
    for (const i of Array.isArray(req.body?.items) ? req.body.items : []) {
      const id = toInt(i.id), price = toMoney(i.unitPrice), stock = STOCK.includes(i.stockStatus) ? i.stockStatus : null;
      if (!Number.isInteger(id) || Number.isNaN(price)) { await client.query("ROLLBACK"); return res.status(400).json({ message: "Check the prices" }); }
      await client.query("UPDATE job_spare_part SET unit_price = $3, stock_status = COALESCE($4, stock_status), note = $5, price_source = 'LOGISTICS', updated_at = CURRENT_TIMESTAMP WHERE id = $1 AND job_id = $2", [id, jobId, price, stock, clean(i.note)?.slice(0, 300) || null]);
    }
    for (const q of Array.isArray(req.body?.quotes) ? req.body.quotes : []) {
      const id = toInt(q.id);
      if (!Number.isInteger(id)) continue;
      if (q.price === "" || q.price === null || q.price === undefined) continue;
      const price = toMoney(q.price);
      if (Number.isNaN(price)) { await client.query("ROLLBACK"); return res.status(400).json({ message: "Check the quoted prices" }); }
      await client.query("UPDATE job_spare_quote SET quoted_price = $3, quoted_note = $4, quoted_at = CURRENT_TIMESTAMP, status = 'QUOTED' WHERE id = $1 AND job_id = $2", [id, jobId, price, clean(q.note)?.slice(0, 300) || null]);
    }
    await client.query("UPDATE job_spare_parts SET logistics_updated_at = CURRENT_TIMESTAMP WHERE job_id = $1", [jobId]);
    await client.query("COMMIT");
    return res.json({ message: "Updated. Thank you." });
  } catch (e) {
    try { await client.query("ROLLBACK"); } catch (_) { /* ignore */ }
    console.error("public spare parts update:", e.code, e.message);
    return res.status(500).json({ message: "Server error" });
  } finally { client.release(); }
});

router.notifyInventory = notifyInventory;   // used by the Job Inspection route to notify Inventory when the parts are sent automatically while signing
module.exports = router;