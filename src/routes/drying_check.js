// routes/drying_check.routes.js   (NEW file)
// Wash "Drying Area" stage: exterior drying checklist, fluid level inspection (price = litres x price per litre),
// filters (cleaned / replace from the stock / not in stock = photo + request), "Go to Inspection" Yes / Not Yet.
// Mount (same prefix as the other stage routes):   app.use("/evidence", require("./routes/drying_check.routes"));      (needs express.json({ limit: "4mb" }) because of the filter photo)
// Run wash_drying_check.sql first.
const express = require("express");
const router = express.Router();
const pool = require("../config/db");
const authenticateToken = require("../middleware/authMiddleware");
const { requirePermission } = require("./permissions"); // "dryingcheck.manage" = edit the checklist and the prices
const { syncWashInvoice } = require("./wash_invoice.helper"); // the fluids / filters are added to the invoice of the job

const ADMIN_ROLE_ID = 1;
const QUALITY = ["Good", "Dirty", "Contaminated"];
const LEVEL = ["Full", "Low", "Overfilled"];
const ACTION = ["None", "Top up", "Replace"];
const LITRES = [0, 1.25, 5];                       // drop down values (None = 0)
const DEFAULT_LITRES = { "None": 0, "Top up": 1.25, "Replace": 5 };
const PHOTO_MAX = 1500000;                          // characters of the data URL

const currentUserId = (req) => {
  const n = Number(req.user?.user_id ?? req.user?.id);
  return Number.isInteger(n) ? n : null;
};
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
  const s = clean(v);
  if (s === null) return NaN;
  const n = Number(s);
  return Number.isFinite(n) && n >= 0 && n < 1e10 ? Math.round(n * 100) / 100 : NaN;
};

// Fluids: "sold loose" = billed for the litres used; otherwise sold in packs of pack_litres = billed for whole packs (1 L top up of a 5 L pack = the 5 L).
// Added here (safe to run again) so no separate SQL is needed.
// "new spare part request" events for the in-app alert card (Inventory users see a dismissible card at the top right, besides the push notification)
pool.query(`CREATE TABLE IF NOT EXISTS drying_request_event (id serial PRIMARY KEY, job_id integer NOT NULL, job_no varchar(40), reg_no varchar(40), body text NOT NULL, updated boolean NOT NULL DEFAULT false, created_at timestamptz NOT NULL DEFAULT now())`)
  .catch((e) => console.error("drying_request_event:", e.message));
// live draft of the Drying Area form (saved while the washer types; no stock / request / invoice side effects). Removed when the stage is saved or completed.
pool.query(`CREATE TABLE IF NOT EXISTS job_drying_draft (job_id integer PRIMARY KEY, draft jsonb NOT NULL, saved_by integer, updated_at timestamptz NOT NULL DEFAULT now())`)
  .catch((e) => console.error("job_drying_draft:", e.message));
pool.query("ALTER TABLE drying_fluid ADD COLUMN IF NOT EXISTS sold_loose boolean NOT NULL DEFAULT true")
  .then(() => pool.query("ALTER TABLE drying_fluid ADD COLUMN IF NOT EXISTS pack_litres numeric(8,2) NOT NULL DEFAULT 5"))
  .catch((e) => console.error("drying_fluid pack columns:", e.code, e.message));
// the item (brand) a fluid was taken from: remembered per job so the price is the price of that item
pool.query("ALTER TABLE job_drying_fluid ADD COLUMN IF NOT EXISTS part_id integer")
  .then(() => pool.query("ALTER TABLE job_drying_fluid ADD COLUMN IF NOT EXISTS part_name varchar(300)"))
  .then(() => pool.query("ALTER TABLE job_drying_fluid ADD COLUMN IF NOT EXISTS item_price numeric(12,2)"))
  .then(() => pool.query("ALTER TABLE job_drying_fluid ADD COLUMN IF NOT EXISTS item_unit varchar(30)"))
  .then(() => pool.query("ALTER TABLE job_drying_fluid ADD COLUMN IF NOT EXISTS requested_at timestamp"))
  .catch((e) => console.error("job_drying_fluid item columns:", e.code, e.message));
// "Not applicable": the CHECK constraints of the two row tables only know the old values. Each one is rebuilt once with the new value added to its list
// (nothing to run by hand; a constraint that already has the value is left alone). The ALTER waits for the table lock only 3 s and is tried again later.
async function allowCheckValue(table, column, value) {
  const c = await pool.connect();
  try {
    await c.query("SET lock_timeout = '3s'");
    const r = await c.query("SELECT conname, pg_get_constraintdef(oid) AS def FROM pg_constraint WHERE contype = 'c' AND conrelid = $1::regclass", [table]);
    for (const x of r.rows) {
      if (!new RegExp(`\\b${column}\\b`).test(x.def) || x.def.includes(`'${value}'`)) continue;
      if (!x.def.includes("ARRAY[")) { console.error(`drying check constraint ${x.conname}: unknown form, add '${value}' by hand:`, x.def); continue; }
      const def = x.def.replace("ARRAY[", `ARRAY['${value}'::text, `);
      await c.query("BEGIN");
      try { await c.query(`ALTER TABLE ${table} DROP CONSTRAINT "${x.conname}"`); await c.query(`ALTER TABLE ${table} ADD CONSTRAINT "${x.conname}" ${def}`); await c.query("COMMIT"); }
      catch (e) { try { await c.query("ROLLBACK"); } catch (_) { /* ignore */ } throw e; }
    }
    return true;
  } catch (e) { console.error(`drying check constraint (${table}.${column}):`, e.code, e.message); return false; }
  finally { try { await c.query("RESET lock_timeout"); } catch (_) { /* ignore */ } c.release(); }
}
(async () => {
  const todo = [["job_drying_filter", "action", "NA"], ["job_drying_fluid", "quality", "N/A"], ["job_drying_fluid", "fluid_level", "N/A"]];
  for (let round = 1; round <= 4 && todo.length; round += 1) {
    await new Promise((r) => setTimeout(r, round === 1 ? 6000 : 15000));   // after the other startup statements of this file
    for (let i = 0; i < todo.length;) { if (await allowCheckValue(...todo[i])) todo.splice(i, 1); else i += 1; }
  }
})();
// stock: what the stage took from the inventory (filters / fluids taken from an item) is remembered per row, so saving again never takes it twice
for (const t of ["job_drying_fluid", "job_drying_filter"]) {
  pool.query(`ALTER TABLE ${t} ADD COLUMN IF NOT EXISTS issued_part_id integer`)
    .then(() => pool.query(`ALTER TABLE ${t} ADD COLUMN IF NOT EXISTS issued_qty numeric(12,2) NOT NULL DEFAULT 0`))
    .then(() => pool.query(`ALTER TABLE ${t} ADD COLUMN IF NOT EXISTS issued_loc integer`))
    .catch((e) => console.error(`${t} issue columns:`, e.code, e.message));
}
pool.query("ALTER TABLE job_spare_part ADD COLUMN IF NOT EXISTS drying_req boolean NOT NULL DEFAULT false")   // a Drying Area REQUEST line (Inventory issues it, the washer presses Receive)
  .then(() => pool.query("ALTER TABLE job_spare_part ADD COLUMN IF NOT EXISTS drying_received_at timestamp"))
  .then(async () => {   // "customer approved" is marked by the washer when the request is sent; Inventory cannot reserve / issue before.
    // requests that already exist when this column is first created were sent under the old flow (which asked the same question): they count as approved, once
    const had = (await pool.query("SELECT 1 FROM information_schema.columns WHERE table_name = 'job_spare_part' AND column_name = 'drying_approved_at'")).rowCount > 0;
    await pool.query("ALTER TABLE job_spare_part ADD COLUMN IF NOT EXISTS drying_approved_at timestamptz");
    await pool.query("ALTER TABLE job_spare_part ADD COLUMN IF NOT EXISTS drying_approved_by integer");
    if (!had) await pool.query("UPDATE job_spare_part SET drying_approved_at = COALESCE(created_at, CURRENT_TIMESTAMP) WHERE drying_req = true AND drying_approved_at IS NULL");
  })
  .then(() => pool.query("ALTER TABLE job_spare_part ADD COLUMN IF NOT EXISTS drying_src boolean NOT NULL DEFAULT false"))   // job part lines written by the Drying Area (stock already moved there)
  // which filter / fluid a request line belongs to (F:AIR, F:AC, L:<fluid id>) and the item that was first requested: when Inventory REPLACES the item of the line
  // (Inventory > replace item) the line is still the same request, so the Drying Area must not ask for the original item again
  .then(() => pool.query("ALTER TABLE job_spare_part ADD COLUMN IF NOT EXISTS drying_key varchar(40)"))
  .then(() => pool.query("ALTER TABLE job_spare_part ADD COLUMN IF NOT EXISTS drying_orig_part integer"))
  .catch((e) => console.error("job_spare_part drying_src:", e.code, e.message));
function loadInventory() {   // the inventory routes file holds postMovement (the file name differs between the machines)
  for (const n of ["./inventory.routes", "./inventory", "./Inventory"]) {
    try { return require(n); } catch (e) { if (e.code !== "MODULE_NOT_FOUND" || !String(e.message).includes(n.slice(2))) throw e; }
  }
  throw new Error("The inventory module was not found");
}
// PUSH notification to the Inventory / stores users (same push service + same user lookup as the Bay Station "remind stores")
let pushFn;
function pushService() {
  if (pushFn !== undefined) return pushFn;
  pushFn = null;
  const fsx = require("node:fs"), pathx = require("node:path");
  let found = ["push.routes", "push", "pushRoutes", "push.route", "push_routes", "notification.routes", "notifications"].map((n) => `./${n}`);
  try { found = found.concat(fsx.readdirSync(__dirname).filter((x) => /^push.*\.js$/i.test(x) && x !== pathx.basename(__filename)).map((x) => `./${x}`)); } catch (_) { /* ignore */ }
  for (const pth of found) {
    try { const m = require(pth); if (typeof m?.sendPushToUser === "function") { pushFn = m.sendPushToUser; break; } }
    catch (e) { if (e.code !== "MODULE_NOT_FOUND" || !String(e.message).includes(pth.replace("./", ""))) console.error(`push file ${pth}:`, e.message); }
  }
  return pushFn;
}
async function notifyStores(job, items, updated = false) {
  const send = pushService();
  if (!send) { console.error("drying request push: the push file (exports sendPushToUser) was not found in this folder"); return; }
  const envIds = String(process.env.STORES_PUSH_MENU_IDS || "").split(",").map((x) => x.trim()).filter((x) => /^\d+$/.test(x) && Number(x) > 0).map(Number);
  const menu = envIds.length
    ? await pool.query("SELECT id, route FROM admin_uimenudata WHERE id = ANY($1::int[])", [envIds])
    : await pool.query(`SELECT id, route FROM admin_uimenudata WHERE status <> 'permission' AND route IS NOT NULL AND route NOT IN ('#', '') AND (route ILIKE '/inventory%' OR route ILIKE '/spare-parts%') ORDER BY (route ILIKE '/inventory%') DESC, id`);
  if (menu.rowCount === 0) { console.error("[drying push] no Inventory menu found (set STORES_PUSH_MENU_IDS in .env): nobody was notified"); return; }
  const users = await pool.query(
    `SELECT DISTINCT u.id FROM admin_user u JOIN admin_role r ON r.id = u.role_id
      WHERE r.privileges::text[] && $1::text[] AND COALESCE(r.status, 'active') = 'active'`, [menu.rows.map((m) => String(m.id))]);
  // clicking the notification opens Inventory > Job Cards > Spare part orders with THIS job's parts already open (inventory/page.jsx reads ?tab= and ?job=)
  const base = process.env.STORES_PUSH_URL || menu.rows.find((m) => m.route)?.route || "/inventory";
  const url = `${base}${base.includes("?") ? "&" : "?"}tab=jobcards&sub=orders&job=${job.id}`;
  const body = `Drying Area · ${job.regNo} (${job.jobNo}): ${items.join(", ")}`;
  let sentTo = 0;
  for (const u of users.rows) {
    try { await send(u.id, { title: updated ? "Spare part request updated" : "New spare part request", body, url, tag: `drying-request-${job.id}` }); sentTo += 1; }
    catch (e) { console.error("drying request push:", e.message); }
  }
  console.log(`[drying push] ${job.jobNo}: menu ids ${menu.rows.map((m) => m.id).join(",")}, ${users.rowCount} user(s) with the Inventory page, push sent to ${sentTo}. url ${url}`);
}
// the menu rows of the Inventory / spare-parts pages (a role that has one of them ticked = "Inventory privilege")
async function storesMenuRows() {
  const envIds = String(process.env.STORES_PUSH_MENU_IDS || "").split(",").map((x) => x.trim()).filter((x) => /^\d+$/.test(x) && Number(x) > 0).map(Number);
  return envIds.length
    ? pool.query("SELECT id, route FROM admin_uimenudata WHERE id = ANY($1::int[])", [envIds])
    : pool.query(`SELECT id, route FROM admin_uimenudata WHERE status <> 'permission' AND route IS NOT NULL AND route NOT IN ('#', '') AND (route ILIKE '/inventory%' OR route ILIKE '/spare-parts%') ORDER BY (route ILIKE '/inventory%') DESC, id`);
}
// GET /store-alerts?after=<event id>  -> the new request events for the logged-in Inventory user (polled by StoresRequestToast). Without "after": only the latest id.
router.get("/store-alerts", authenticateToken, async (req, res) => {
  try {
    const menu = await storesMenuRows();
    const uid = currentUserId(req);
    const ok = menu.rowCount > 0 && uid ? (await pool.query(
      `SELECT 1 FROM admin_user u JOIN admin_role r ON r.id = u.role_id WHERE u.id = $1 AND r.privileges::text[] && $2::text[] AND COALESCE(r.status, 'active') = 'active'`, [uid, menu.rows.map((m) => String(m.id))])).rowCount > 0 : false;
    if (!ok) return res.json({ allowed: false, items: [], last: 0 });
    const last = (await pool.query("SELECT COALESCE(MAX(id), 0)::int AS n FROM drying_request_event")).rows[0].n;
    const after = toInt(req.query.after);
    if (!Number.isInteger(after)) return res.json({ allowed: true, items: [], last });
    const items = (await pool.query(
      `SELECT id, job_id AS "jobId", job_no AS "jobNo", reg_no AS "regNo", body, updated, created_at AS "createdAt" FROM drying_request_event
        WHERE id > $1 AND created_at > now() - interval '1 day' ORDER BY id LIMIT 20`, [after])).rows;
    return res.json({ allowed: true, items, last });
  } catch (e) { console.error("store-alerts:", e.code, e.message); return res.status(500).json({ message: "Server error" }); }
});
// the requested items of a job (Drying Area > Request from Logistic & Stock): WAITING (Inventory has not issued it) / ISSUED (ready to receive) / RECEIVED
async function requestState(jobId, db = pool) {
  const r = await db.query(
    `SELECT l.id, l.name, l.qty::float AS qty, l.part_id AS "partId", (l.issued_qty - l.returned_qty)::float AS issued, l.drying_received_at AS "receivedAt", l.drying_approved_at AS "approvedAt", l.drying_key AS "key",
            (l.drying_orig_part IS NOT NULL AND l.part_id IS DISTINCT FROM l.drying_orig_part) AS "replaced",
            (sp.logistics_updated_at IS NOT NULL) AS "logisticsDone"
       FROM job_spare_part l LEFT JOIN job_spare_parts sp ON sp.job_id = l.job_id
      WHERE l.job_id = $1 AND l.drying_req = true ORDER BY l.id`, [jobId]);
  const lines = r.rows.map((l) => ({
    id: l.id, name: l.name, key: l.key, replaced: l.replaced, qty: l.qty, issued: l.issued, receivedAt: l.receivedAt, approved: Boolean(l.approvedAt),
    status: l.receivedAt ? "RECEIVED" : (l.partId ? l.issued >= l.qty : l.logisticsDone) ? "ISSUED" : "WAITING",
  }));
  return { lines, canReceive: lines.some((l) => l.status === "ISSUED"), pending: lines.filter((l) => l.status !== "RECEIVED").length };
}
const stockFail = (status, message) => Object.assign(new Error(message), { status, expose: true });
// Brings the stock to what the stage needs. Only the COMPLETION of the stage moves the stock (a plain Save does not).
// wantQty of wantPartId must be out of the stock; prev = what was taken before (part, qty, location). Changed / removed item: the old one goes back.
async function settleStock(client, { complete, prev, wantPartId, wantQty, jobId, refNo, userId, note }) {
  const prevPart = prev?.issued_part_id || null, prevQty = Number(prev?.issued_qty) || 0;
  let loc = prev?.issued_loc || null;
  if (!complete) return { partId: prevPart, qty: prevQty, loc };
  const inv = loadInventory();
  const target = wantPartId && wantQty > 0 ? Number(wantQty) : 0;
  let have = prevPart && prevPart === wantPartId ? prevQty : 0;
  if (prevPart && prevQty > 0 && (!target || prevPart !== wantPartId)) {                    // another item / removed: the old one goes back to the stock
    const back = loc || (await client.query("SELECT id FROM stock_location WHERE is_active ORDER BY id LIMIT 1")).rows[0]?.id;
    if (back) await inv.postMovement(client, { partId: prevPart, locationId: back, type: "RETURN", qty: prevQty, jobId, refNo, note: `${note} (changed)`, userId });
    have = 0; loc = null;
  }
  const delta = Math.round((target - have) * 100) / 100;
  if (delta > 0) {
    const b = await client.query("SELECT location_id AS loc FROM stock_balance WHERE part_id = $1 AND qty_on_hand - qty_reserved >= $2 ORDER BY qty_on_hand DESC LIMIT 1", [wantPartId, delta]);
    if (!b.rowCount) {
      const nm = (await client.query("SELECT name FROM spare_part WHERE id = $1", [wantPartId])).rows[0]?.name || "item";
      throw stockFail(400, `Not enough stock of ${nm} (needed ${delta})`);
    }
    loc = loc || b.rows[0].loc;
    await inv.postMovement(client, { partId: wantPartId, locationId: have > 0 ? loc : b.rows[0].loc, type: "ISSUE", qty: -delta, jobId, refNo, note, userId });
    if (!have) loc = b.rows[0].loc;
  } else if (delta < 0 && loc) {
    await inv.postMovement(client, { partId: wantPartId, locationId: loc, type: "RETURN", qty: -delta, jobId, refNo, note: `${note} (changed)`, userId });
  }
  return target > 0 ? { partId: wantPartId, qty: target, loc } : { partId: null, qty: 0, loc: null };
}
const MAX_LITRES = 100;
const isLitreUnit = (u) => /^(l|ltr|ltrs|lt|litre|litres|liter|liters)$/i.test(String(u || "").trim());
// price of a fluid taken from an item: an item sold per LITRE = litres x price; an item sold per can / bottle / piece = whole packs x price (pack = the pack size of the fluid, Prices window)
const itemFluidAmount = (litres, price, unit, packLitres) => {
  const l = Number(litres) || 0;
  if (!(l > 0)) return 0;
  const pack = Number(packLitres) > 0 ? Number(packLitres) : 5;
  const units = isLitreUnit(unit) ? l : Math.ceil(l / pack - 1e-9);
  return Math.round(units * Number(price) * 100) / 100;
};
const fluidAmount = (litres, ppl, soldLoose, packLitres) => {
  const l = Number(litres) || 0;
  if (!(l > 0)) return 0;
  const pack = Number(packLitres) > 0 ? Number(packLitres) : 5;
  const billed = soldLoose === false ? Math.ceil(l / pack - 1e-9) * pack : l;
  return Math.round(billed * ppl * 100) / 100;
};

const JOB_SQL = `
  SELECT j.id, j.job_no AS "jobNo", j.reg_no AS "regNo", j.status, j.current_stage_no AS "stageNo",
         j.department_id AS "departmentId", d.name AS "departmentName",
         COALESCE(d.has_drying_check, false) AS "hasDrying", d.drying_check_stage_no AS "dryingStageNo",
         c.customer_name AS "customerName"
  FROM job j
  JOIN customer c ON c.id = j.customer_id
  LEFT JOIN department d ON d.id = j.department_id
  WHERE j.id = $1`;

async function isAdminUser(req) {
  const uid = currentUserId(req);
  if (!uid) return false;
  const r = await pool.query("SELECT role_id FROM admin_user WHERE id = $1", [uid]);
  return r.rowCount > 0 && Number(r.rows[0].role_id) === ADMIN_ROLE_ID;
}

/* GET /drying-check-department/:name */
router.get("/drying-check-department/:name", authenticateToken, async (req, res) => {
  const name = clean(req.params.name);
  if (!name) return res.status(400).json({ message: "Invalid department" });
  try {
    const r = await pool.query(
      `SELECT id, name, COALESCE(has_drying_check, false) AS "hasDryingCheck", drying_check_stage_no AS "dryingCheckStageNo"
         FROM department WHERE lower(name) = lower($1) AND is_active`, [name]);
    if (r.rowCount === 0) return res.status(404).json({ message: "Department not found" });
    return res.json(r.rows[0]);
  } catch (error) {
    console.error("drying-check-department:", error.code, error.message);
    return res.status(500).json({ message: "Server error" });
  }
});

/* GET /jobs/:id/drying-check -> everything the window needs */
router.get("/jobs/:id/drying-check", authenticateToken, async (req, res) => {
  const jobId = toInt(req.params.id);
  if (!Number.isInteger(jobId)) return res.status(400).json({ message: "Invalid job" });
  try {
    const jr = await pool.query(JOB_SQL, [jobId]);
    if (jr.rowCount === 0) return res.status(404).json({ message: "Job not found" });
    const job = jr.rows[0];
    if (!job.hasDrying) return res.status(409).json({ message: `The drying area stage is not used in the ${job.departmentName || "selected"} department` });

    const [items, results, saved, fluidMaster, fluidRows, ftypes, filterRows, draftRow] = await Promise.all([
      pool.query(`SELECT id, group_name AS "groupName", name FROM job_drying_item WHERE department_id = $1 AND is_active ORDER BY sort_order, id`, [job.departmentId]),
      pool.query("SELECT item_id FROM job_drying_result WHERE job_id = $1 AND checked AND item_id IS NOT NULL", [jobId]),
      pool.query(`SELECT go_inspection AS "goInspection", total_charge::float AS "totalCharge", completed_at AS "completedAt" FROM job_drying_check WHERE job_id = $1`, [jobId]),
      pool.query(`SELECT id, name, price_per_litre::float AS "pricePerLitre", sold_loose AS "soldLoose", pack_litres::float AS "packLitres" FROM drying_fluid WHERE is_active ORDER BY sort_order, id`),
      pool.query(`SELECT fluid_id AS "fluidId", fluid_name AS "fluidName", quality, fluid_level AS "level", action, litres::float AS litres, amount::float AS amount, part_id AS "partId", part_name AS "partName", item_price::float AS "itemPrice", item_unit AS "itemUnit", requested_at AS "requestedAt" FROM job_drying_fluid WHERE job_id = $1`, [jobId]),
      pool.query(`SELECT kind, label, clean_price::float AS "cleanPrice" FROM drying_filter_type ORDER BY sort_order, kind`),
      pool.query(`SELECT kind, action, part_id AS "partId", part_name AS "partName", price::float AS price, price_source AS "priceSource", description, photo, requested_at AS "requestedAt" FROM job_drying_filter WHERE job_id = $1`, [jobId]),
      pool.query(`SELECT draft, updated_at AS "updatedAt" FROM job_drying_draft WHERE job_id = $1`, [jobId]).catch(() => ({ rows: [] }))
    ]);
    const checked = new Set(results.rows.map((r) => r.item_id));
    const savedFluid = new Map(fluidRows.rows.map((r) => [r.fluidId, r]));
    const savedFilter = new Map(filterRows.rows.map((r) => [r.kind, r]));
    const admin = await isAdminUser(req);
    const s = saved.rows[0] || null;
    const reached = job.status === "IN_PROGRESS" && job.stageNo >= job.dryingStageNo;
    const locked = Boolean(s?.completedAt) && !admin; // after the stage is completed only the administrator can change it
    return res.json({
      job: { id: job.id, jobNo: job.jobNo, regNo: job.regNo, customerName: job.customerName, departmentId: job.departmentId, departmentName: job.departmentName, stageNo: job.stageNo, dryingStageNo: job.dryingStageNo },
      items: items.rows.map((i) => ({ ...i, checked: checked.has(i.id) })),
      fluids: fluidMaster.rows.map((f) => {
        const v = savedFluid.get(f.id);
        return { id: f.id, name: f.name, pricePerLitre: f.pricePerLitre, soldLoose: f.soldLoose, packLitres: f.packLitres, partId: v?.partId || null, partName: v?.partName || "", itemPrice: v?.itemPrice ?? null, itemUnit: v?.itemUnit || "", quality: v?.quality || "", level: v?.level || "", action: v?.action || "", litres: v ? v.litres : 0 };
      }),
      filters: ftypes.rows.map((t) => ({ kind: t.kind, label: t.label, cleanPrice: t.cleanPrice, saved: savedFilter.get(t.kind) || null })),
      options: { quality: QUALITY, level: LEVEL, action: ACTION, litres: LITRES, defaultLitres: DEFAULT_LITRES, maxLitres: MAX_LITRES },
      saved: s,
      draft: draftRow.rows[0] ? { ...draftRow.rows[0].draft, updatedAt: draftRow.rows[0].updatedAt } : null,
      requests: await requestState(jobId),
      canRecord: reached && !locked,
      locked,
    });
  } catch (error) {
    console.error("Error loading the drying check:", error.code, error.message);
    return res.status(500).json({ message: "Server error" });
  }
});

/* GET /drying-filter-parts?kind=AIR|AC&q=  -> stock search for the filters.
   With nothing typed: the filter items (name or category contains "filter") are listed.
   With text typed: ANY active item of the Items list that matches (name, brand, part no, SKU, barcode), filter items first. */
router.get("/drying-filter-parts", authenticateToken, async (req, res) => {
  const kind = req.query.kind === "AC" ? "AC" : "AIR";
  const q = clean(req.query.q);
  // A/C filters are usually named "A/C", "AC" or "cabin"; the air filter search shows the rest first
  const acLike = "(p.name ILIKE '%a/c%' OR p.name ILIKE '% ac %' OR p.name ILIKE 'ac %' OR p.name ILIKE '%cabin%' OR p.name ILIKE '%pollen%')";
  const filterLike = "(p.name ILIKE '%filter%' OR c.name ILIKE '%filter%')";
  try {
    const r = await pool.query(
      `SELECT p.id, p.part_no AS "partNo", p.name, p.brand, p.quality, p.price::float AS price, p.stock_qty AS "stockQty", p.image_url AS "imageUrl"
         FROM spare_part p LEFT JOIN inventory_category c ON c.id = p.category_id
        WHERE p.is_active
          AND (CASE WHEN $1::text IS NULL THEN ${filterLike} ELSE (p.name ILIKE '%' || $1 || '%' OR p.brand ILIKE '%' || $1 || '%' OR p.part_no ILIKE '%' || $1 || '%' OR p.sku ILIKE '%' || $1 || '%' OR p.barcode = $1) END)
        ORDER BY ${filterLike} DESC, (${acLike}) = ($2::text = 'AC') DESC, (p.stock_qty > 0) DESC, p.name, p.id LIMIT 30`,
      [q, kind]
    );
    return res.json(r.rows);
  } catch (error) {
    console.error("drying-filter-parts:", error.code, error.message);
    return res.status(500).json({ message: "Server error" });
  }
});

/* GET /drying-fluid-parts?fluidId=&q=  -> the items of the Items list for a fluid (oils: Mobil, Castrol ...).
   Nothing typed: the items that fit the fluid (name / category: oil, lubricant, coolant, washer ...). Text typed: ANY active item that matches. */
router.get("/drying-fluid-parts", authenticateToken, async (req, res) => {
  const fluidId = toInt(req.query.fluidId);
  const q = clean(req.query.q);
  try {
    let fname = "";
    if (Number.isInteger(fluidId)) fname = ((await pool.query("SELECT name FROM drying_fluid WHERE id = $1", [fluidId])).rows[0]?.name || "").toLowerCase();
    const pat = [];
    if (/oil/.test(fname)) pat.push("%oil%", "%lubricant%");
    if (/coolant|antifreeze/.test(fname)) pat.push("%coolant%", "%antifreeze%");
    if (/washer|wiper/.test(fname)) pat.push("%washer%", "%wiper%");
    if (/brake/.test(fname)) pat.push("%brake fluid%", "%brake%");
    if (/power steering|steering/.test(fname)) pat.push("%steering%");
    if (/transmission|gear|atf|cvt/.test(fname)) pat.push("%atf%", "%cvt%", "%gear%", "%transmission%");
    if (!pat.length) pat.push("%oil%", "%fluid%", "%coolant%", "%lubricant%");
    const r = await pool.query(
      `SELECT p.id, p.name, p.brand, p.part_no AS "partNo", p.unit, p.price::float AS price, p.stock_qty AS "stockQty", p.image_url AS "imageUrl"
         FROM spare_part p LEFT JOIN inventory_category c ON c.id = p.category_id
        WHERE p.is_active
          AND (CASE WHEN $1::text IS NULL THEN (p.name ILIKE ANY($2::text[]) OR c.name ILIKE ANY($2::text[]))
                    ELSE (p.name ILIKE '%' || $1 || '%' OR p.brand ILIKE '%' || $1 || '%' OR p.part_no ILIKE '%' || $1 || '%' OR p.sku ILIKE '%' || $1 || '%' OR p.barcode = $1) END)
        ORDER BY (p.name ILIKE ANY($2::text[]) OR c.name ILIKE ANY($2::text[])) DESC, (p.stock_qty > 0) DESC, p.name, p.id LIMIT 30`,
      [q, pat]);
    return res.json(r.rows);
  } catch (error) {
    console.error("drying-fluid-parts:", error.code, error.message);
    return res.status(500).json({ message: "Server error" });
  }
});

/* PUT /jobs/:id/drying-check
   { checkedItemIds: [], fluids: [{ fluidId, quality, level, action, litres }],
     filters: [{ kind, action: "CLEANED"|"REPLACE", partId?, partName?, price?, priceSource?, description?, photo?, requested? }],
     goInspection: true|false, complete: bool }
   complete = everything is filled in and Go to Inspection = Yes. The first time, the stage is finished. */
// POST /jobs/:id/drying-check/receive -> the washer confirms that the requested items issued by Inventory were received
router.post("/jobs/:id/drying-check/receive", authenticateToken, async (req, res) => {
  const jobId = toInt(req.params.id);
  if (!Number.isInteger(jobId)) return res.status(400).json({ message: "Invalid job" });
  try {
    const st = await requestState(jobId);
    if (st.lines.length === 0) return res.status(404).json({ message: "Nothing was requested for this job" });
    if (!st.canReceive) return res.status(409).json({ message: "Inventory has not issued the requested items yet" });
    const ids = st.lines.filter((l) => l.status === "ISSUED").map((l) => l.id);
    await pool.query("UPDATE job_spare_part SET drying_received_at = CURRENT_TIMESTAMP WHERE id = ANY($1::int[])", [ids]);
    return res.json({ message: "Received", requests: await requestState(jobId) });
  } catch (e) { console.error("drying receive:", e.code, e.message); return res.status(500).json({ message: "Server error" }); }
});

router.put("/jobs/:id/drying-check", authenticateToken, async (req, res) => {
  const jobId = toInt(req.params.id);
  if (!Number.isInteger(jobId)) return res.status(400).json({ message: "Invalid job" });
  const b = req.body || {};
  const complete = b.complete === true;
  const customerApproved = b.customerApproved === true;   // the washer confirmed "Has the customer approved these extra items?" = Yes (sent with "Send request")
  const goInspection = b.goInspection === true;
  const ids = [...new Set((Array.isArray(b.checkedItemIds) ? b.checkedItemIds : []).map(toInt))].filter((n) => Number.isInteger(n));
  const fluidIn = Array.isArray(b.fluids) ? b.fluids : [];
  const filterIn = Array.isArray(b.filters) ? b.filters : [];

  const t0 = Date.now();
  const userId = currentUserId(req);
  const admin = await isAdminUser(req);
  const client = await pool.connect();
  const bad = async (code, message) => { await client.query("ROLLBACK"); return res.status(code).json({ message }); };
  try {
    await client.query("BEGIN");
    const jr = await client.query(JOB_SQL.replace("WHERE j.id = $1", "WHERE j.id = $1 FOR UPDATE OF j"), [jobId]);
    if (jr.rowCount === 0) return bad(404, "Job not found");
    const job = jr.rows[0];
    if (!job.hasDrying) return bad(409, "The drying area stage is not used in this department");
    if (job.status !== "IN_PROGRESS" || job.stageNo < job.dryingStageNo) return bad(409, "This job is not ready for the drying area stage");
    const cur = await client.query("SELECT completed_at FROM job_drying_check WHERE job_id = $1", [jobId]);
    if (cur.rows[0]?.completed_at && !admin) return bad(403, "This stage is completed. Only the administrator can change it.");

    /* exterior checklist */
    const items = await client.query("SELECT id, group_name, name FROM job_drying_item WHERE department_id = $1 AND is_active ORDER BY sort_order, id", [job.departmentId]);
    const valid = new Set(items.rows.map((i) => i.id));
    const checked = new Set(ids.filter((id) => valid.has(id)));

    /* fluids: the price comes from the server (litres x price per litre), never from the browser */
    const master = await client.query("SELECT id, name, price_per_litre::float AS ppl, sold_loose AS loose, pack_litres::float AS pack FROM drying_fluid WHERE is_active ORDER BY sort_order, id");
    const fluidRowsOut = [];
    for (const f of master.rows) {
      const v = fluidIn.find((x) => toInt(x?.fluidId) === f.id) || {};
      const quality = QUALITY.includes(v.quality) ? v.quality : v.quality === "N/A" ? "N/A" : null;   // "N/A" = Not applicable (this fluid does not apply to the vehicle)
      const level = LEVEL.includes(v.level) ? v.level : v.level === "N/A" ? "N/A" : null;
      const action = ACTION.includes(v.action) ? v.action : null;
      let litres = Number(v.litres);                       // any amount (e.g. 1 L top up), not only the old drop-down values
      if (!Number.isFinite(litres) || litres < 0 || litres > MAX_LITRES) litres = action ? DEFAULT_LITRES[action] : 0;
      litres = Math.round(litres * 100) / 100;
      if (action === "None" || !action) litres = 0;
      if (action && action !== "None" && litres === 0) litres = DEFAULT_LITRES[action];
      let amount = fluidAmount(litres, f.ppl, f.loose, f.pack);   // loose = litres x price; pack = whole packs x price
      let partId = null, partName = null, itemPrice = null, itemUnit = null;
      const pid = toInt(v.partId);
      if (Number.isInteger(pid) && action && action !== "None") {       // taken from an item (brand): the price of THAT item, read here, never from the browser
        const ip = await client.query("SELECT id, name, price::float AS price, unit FROM spare_part WHERE id = $1", [pid]);
        if (ip.rowCount === 0) return bad(400, `The selected item for ${f.name} was not found`);
        partId = ip.rows[0].id; partName = ip.rows[0].name; itemPrice = ip.rows[0].price; itemUnit = ip.rows[0].unit || null;
        amount = itemFluidAmount(litres, itemPrice, itemUnit, f.pack);
      }
      if (complete && (!quality || !level || !action)) return bad(400, `Select the quality, fluid level and action of ${f.name}`);
      // price per litre as billed (amount / litres) so anything that multiplies litres x price gives the same amount
      const units = partId ? (isLitreUnit(itemUnit) ? litres : Math.ceil(litres / (Number(f.pack) > 0 ? Number(f.pack) : 5) - 1e-9)) : 0;   // what leaves the stock: litres (item sold per litre) or whole packs
      fluidRowsOut.push({ id: f.id, name: f.name, quality, level, action, litres, ppl: litres > 0 ? Math.round((amount / litres) * 100) / 100 : f.ppl, amount, partId, partName, itemPrice, itemUnit, units, requested: Boolean(action && action !== "None" && partId && v.requested === true) });
    }

    /* filters */
    const types = await client.query("SELECT kind, label, clean_price::float AS cp FROM drying_filter_type ORDER BY sort_order, kind");
    const filterRowsOut = [];
    for (const t of types.rows) {
      const v = filterIn.find((x) => x?.kind === t.kind) || {};
      const action = v.action === "CLEANED" || v.action === "REPLACE" || v.action === "NA" ? v.action : null;   // NA = Not applicable
      if (complete && !action) return bad(400, `Select Cleaned or Replace for ${t.label}`);
      let partId = null, partName = clean(v.partName), price = 0, source = null;
      const description = clean(v.description);
      let photo = clean(v.photo);
      if (description && description.length > 1000) return bad(400, "The description is too long");
      if (photo && (!/^data:image\/(jpeg|png);base64,[A-Za-z0-9+/=]+$/.test(photo) || photo.length > PHOTO_MAX)) return bad(400, "The photo is not valid or too large");
      if (action === "NA") {
        price = 0; source = "SERVICE"; partName = null; photo = null;
      } else if (action === "CLEANED") {
        price = t.cp; source = "SERVICE"; partName = null; photo = null;
      } else if (action === "REPLACE") {
        const pid = toInt(v.partId);
        if (Number.isInteger(pid)) {
          const p = await client.query("SELECT id, name, price::float AS price FROM spare_part WHERE id = $1", [pid]);
          if (p.rowCount === 0) return bad(400, `The selected ${t.label} was not found in the stock list`);
          partId = p.rows[0].id; partName = p.rows[0].name; price = p.rows[0].price; source = "CATALOG"; photo = null;
        } else if (v.priceSource === "MANUAL" || v.price !== undefined) {
          const m = toMoney(v.price);
          price = Number.isNaN(m) ? 0 : m; source = "MANUAL";
          if (complete && !(price > 0)) return bad(400, `Enter the price of the ${t.label} (or select it from the stock)`);
          if (complete && !partName) return bad(400, `Enter the name of the ${t.label}`);
        }
        // no item picked here: the new filter is added in the Extra Job Scope window (its price is charged there), so a Replace without an item is allowed
      }
      if (action === "REPLACE" && !source) source = "SERVICE";   // no item here: the new filter is added in Extra Job Scope
      const requested = action === "REPLACE" && v.requested === true;
      filterRowsOut.push({ kind: t.kind, action, partId, partName, price, source, description: action === "REPLACE" ? description : null, photo: action === "REPLACE" ? photo : null, requested });
    }

    if (complete) {
      if (!goInspection) return bad(400, "Select Yes for “Go to Inspection”");
    }

    const total = Math.round((fluidRowsOut.reduce((s, f) => s + f.amount, 0) + filterRowsOut.reduce((s, f) => s + (f.action ? f.price : 0), 0)) * 100) / 100;

    await client.query(
      `INSERT INTO job_drying_check (job_id, go_inspection, total_charge, completed_at, saved_by)
       VALUES ($1, $2, $3, CASE WHEN $4::boolean THEN CURRENT_TIMESTAMP END, $5)
       ON CONFLICT (job_id) DO UPDATE SET go_inspection = EXCLUDED.go_inspection, total_charge = EXCLUDED.total_charge,
         completed_at = CASE WHEN $4::boolean THEN COALESCE(job_drying_check.completed_at, CURRENT_TIMESTAMP) ELSE job_drying_check.completed_at END,
         saved_by = EXCLUDED.saved_by, updated_at = CURRENT_TIMESTAMP`,
      [jobId, goInspection, total, complete, userId]
    );
    // the exterior drying checklist is no longer part of this stage: job_drying_result is left as it is (old jobs keep what was ticked)

    const prevFluid = new Map((await client.query("SELECT fluid_id, issued_part_id, issued_qty, issued_loc, requested_at FROM job_drying_fluid WHERE job_id = $1", [jobId])).rows.map((r) => [r.fluid_id, r]));
    const prevFilter = new Map((await client.query("SELECT kind, issued_part_id, issued_qty, issued_loc, requested_at FROM job_drying_filter WHERE job_id = $1", [jobId])).rows.map((r) => [r.kind, r]));
    const refNo = job.jobNo;
    // what was requested NOW (not in an earlier save): only these go out as a push notification
    // everything that needs a part from the stock goes through Logistic & Stock when the stage is completed (the lines are created if they were not sent yet; the stage then waits for Inventory + Receive)
    if (complete) {
      fluidRowsOut.forEach((f) => { if ((f.action === "Top up" || f.action === "Replace") && f.partId) f.requested = true; });   // only a fluid with an item from the stock goes to Inventory
      filterRowsOut.forEach((f) => { if (f.action === "REPLACE") f.requested = true; });
    }
    const pushItems = [
      ...fluidRowsOut.filter((f) => f.requested && !prevFluid.get(f.id)?.requested_at).map((f) => `${f.partName || f.name} ${f.litres} L`),
      ...filterRowsOut.filter((f) => f.action === "REPLACE" && f.requested && !prevFilter.get(f.kind)?.requested_at).map((f) => `${f.partName || f.description || f.kind + " filter"}`),
    ];
    await client.query("DELETE FROM job_drying_fluid WHERE job_id = $1", [jobId]);
    for (const f of fluidRowsOut) {
      const empty = !f.quality && !f.level && !f.action;
      // the stock: an item (brand) chosen for the fluid leaves the inventory when the stage is completed
      const st = await settleStock(client, { complete, prev: prevFluid.get(f.id), wantPartId: empty || f.requested ? null : f.partId, wantQty: empty || f.requested ? 0 : f.units, jobId, refNo, userId, note: `Drying Area: ${f.name}` });
      if (empty) continue;
      await client.query(
        `INSERT INTO job_drying_fluid (job_id, fluid_id, fluid_name, quality, fluid_level, action, litres, price_per_litre, amount, part_id, part_name, item_price, item_unit, issued_part_id, issued_qty, issued_loc, requested_at) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16, CASE WHEN $17::boolean THEN CURRENT_TIMESTAMP END)`,
        [jobId, f.id, f.name, f.quality, f.level, f.action, f.litres, f.ppl, f.amount, f.partId, f.partName, f.itemPrice, f.itemUnit, st.partId, st.qty, st.loc, f.requested]
      );
    }
    for (const f of filterRowsOut) {
      const st = await settleStock(client, { complete, prev: prevFilter.get(f.kind), wantPartId: f.action === "REPLACE" && !f.requested ? f.partId : null, wantQty: f.action === "REPLACE" && !f.requested && f.partId ? 1 : 0, jobId, refNo, userId, note: `Drying Area: ${f.kind} filter` });
      await client.query("DELETE FROM job_drying_filter WHERE job_id = $1 AND kind = $2", [jobId, f.kind]);
      if (!f.action) continue;
      await client.query(
        `INSERT INTO job_drying_filter (job_id, kind, action, part_id, part_name, price, price_source, description, photo, requested_at, issued_part_id, issued_qty, issued_loc)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9, CASE WHEN $10::boolean THEN CURRENT_TIMESTAMP END, $11, $12, $13)`,
        [jobId, f.kind, f.action, f.partId, f.partName, f.price, f.source, f.description, f.photo, f.requested, st.partId, st.qty, st.loc]
      );
    }

    // The items taken here are also listed in Inventory > Job Orders (job parts of this job). The stock was already moved above, so the lines only
    // RECORD the issued quantity (price 0: the Drying Area charge is billed through the wash invoice, never twice).
    await client.query("DELETE FROM job_spare_part WHERE job_id = $1 AND drying_src = true AND NOT drying_req", [jobId]);
    const taken = await client.query(
      `SELECT t.part_id, SUM(t.q)::numeric(12,2) AS qty, MAX(t.loc) AS loc FROM (
         SELECT issued_part_id AS part_id, issued_qty AS q, issued_loc AS loc FROM job_drying_fluid WHERE job_id = $1 AND issued_part_id IS NOT NULL AND issued_qty > 0
         UNION ALL
         SELECT issued_part_id, issued_qty, issued_loc FROM job_drying_filter WHERE job_id = $1 AND issued_part_id IS NOT NULL AND issued_qty > 0
       ) t GROUP BY t.part_id`, [jobId]);
    for (const t of taken.rows) {
      await client.query(
        `INSERT INTO job_spare_part (job_id, part_id, name, brand, quality, qty, unit_price, price_source, stock_status, created_by, issued_qty, reserved_qty, returned_qty, issue_location_id, drying_src)
         SELECT $1, p.id, p.name, p.brand, p.quality, GREATEST(1, CEIL($2::numeric))::int, 0, 'CATALOG', 'IN_STOCK', $3, $2::numeric, 0, 0, $4, true FROM spare_part p WHERE p.id = $5`,
        [jobId, t.qty, userId, t.loc, t.part_id]);
    }

    // REQUEST lines (Inventory > Spare Part Orders): what the washer asked from Logistic & Stock. Lines already issued / received are kept as they are.
    const wanted = filterRowsOut.filter((f) => f.action === "REPLACE" && f.requested);
    const wantedFluids = fluidRowsOut.filter((f) => f.requested);
    let reqLines = [
      ...wanted.map((f) => ({ key: `F:${f.kind}`, name: String(f.partName || f.description || `${f.kind} filter`).slice(0, 200), partId: f.partId, qty: 1, price: f.partId ? (f.price === "" ? null : f.price) : (Number(f.price) || 0) })),
      // the fluid line carries its REAL charge (the same amount as the Charge on the Drying Area form): qty x unit price = the charge, so Inventory sees the real price
      ...wantedFluids.map((f) => { const q = f.partId ? Math.max(1, Math.ceil(f.units > 0 ? f.units : 1)) : 1; return { key: `L:${f.id}`, name: `${f.partName || f.name} - ${f.action} ${f.litres} L`.slice(0, 200), partId: f.partId, qty: q, price: Math.round(((Number(f.amount) || 0) / q) * 100) / 100 }; }),   // job_spare_part.qty is a whole number >= 1 (the exact litres are in the line name)   // job_spare_part.qty is a whole number >= 1 (the exact litres are in the line name)
    ];
    // what Inventory already has as request lines (before this save): any line that is NEW or CHANGED (e.g. 1.25 L -> 2 L renames the line) goes out as a push notification
    const existing = (await client.query("SELECT name, drying_key AS key, part_id, drying_orig_part AS orig, (issued_qty - returned_qty)::float AS out, drying_received_at AS rec FROM job_spare_part WHERE job_id = $1 AND drying_req = true", [jobId])).rows;
    const beforeNames = new Set(existing.map((r) => r.name));
    // a line Inventory already acted on (replaced the item, issued it, or the washer received it) belongs to Inventory: the form never rewrites or re-requests it
    const lockedKeys = new Set(existing.filter((r) => r.key && (r.rec || r.out > 0 || (r.orig && r.part_id !== r.orig))).map((r) => r.key));
    const wantKeys = new Set(reqLines.map((x) => x.key));
    const protectKeys = [...lockedKeys].filter((k) => wantKeys.has(k));
    reqLines = reqLines.filter((x) => !lockedKeys.has(x.key));
    const changedLines = reqLines.filter((x) => !beforeNames.has(x.name));
    const wasUpdate = beforeNames.size > 0;
    await client.query("DELETE FROM job_spare_part WHERE job_id = $1 AND drying_req = true AND issued_qty = 0 AND NOT (name = ANY($2::text[])) AND NOT (COALESCE(drying_key, '') = ANY($3::text[]))", [jobId, reqLines.map((x) => x.name), protectKeys]);
    if (reqLines.length) {
      await client.query("INSERT INTO job_spare_parts (job_id) SELECT $1 WHERE NOT EXISTS (SELECT 1 FROM job_spare_parts WHERE job_id = $1)", [jobId]);
      // the request reaches Logistic & Stock: the order shows as "waiting for Logistics" (dashboard count + Spare Part Orders > Waiting) until they update it
      await client.query("UPDATE job_spare_parts SET link_sent_at = COALESCE(link_sent_at, CURRENT_TIMESTAMP), completed_at = NULL, no_parts_needed = false, updated_at = CURRENT_TIMESTAMP WHERE job_id = $1", [jobId]);
      const haveNames = new Set((await client.query("SELECT name FROM job_spare_part WHERE job_id = $1 AND drying_req = true", [jobId])).rows.map((r) => r.name));
      for (const x of reqLines) {
        if (haveNames.has(x.name)) {   // a line that was sent earlier: refresh its price (and qty while nothing is reserved / issued), so it never shows an old / zero price
          if (x.price !== null && x.price !== undefined && x.price !== "") {
            await client.query("UPDATE job_spare_part SET unit_price = $3::numeric, qty = CASE WHEN issued_qty = 0 AND reserved_qty = 0 THEN GREATEST(1, CEIL($4::numeric))::int ELSE qty END, drying_key = COALESCE(drying_key, $5), drying_orig_part = COALESCE(drying_orig_part, part_id), updated_at = CURRENT_TIMESTAMP WHERE job_id = $1 AND drying_req = true AND name = $2", [jobId, x.name, x.price, x.qty, x.key]);
          }
          continue;
        }
        if (x.partId) {
          await client.query(
            `INSERT INTO job_spare_part (job_id, part_id, name, brand, quality, qty, unit_price, price_source, stock_status, created_by, drying_src, drying_req, drying_key, drying_orig_part)
             SELECT $1, p.id, $5, p.brand, p.quality, GREATEST(1, CEIL($3::numeric))::int, COALESCE($6::numeric, 0), 'CATALOG', 'UNKNOWN', $2, true, true, $7, p.id FROM spare_part p WHERE p.id = $4`,
            [jobId, userId, x.qty, x.partId, x.name, x.price, x.key]);
        } else {
          await client.query(
            `INSERT INTO job_spare_part (job_id, name, qty, unit_price, price_source, stock_status, created_by, drying_src, drying_req, drying_key) VALUES ($1, $2, $3, $4, 'MANUAL', 'UNKNOWN', $5, true, true, $6)`,
            [jobId, x.name, x.qty, Number(x.price) || 0, userId, x.key]);
        }
      }
    }
    if (customerApproved) {   // the approval is recorded on the request lines; Inventory can reserve / issue them only after this
      await client.query("UPDATE job_spare_part SET drying_approved_at = COALESCE(drying_approved_at, CURRENT_TIMESTAMP), drying_approved_by = COALESCE(drying_approved_by, $2) WHERE job_id = $1 AND drying_req = true", [jobId, userId]);
    }
    if (complete) {   // the stage cannot be completed while requested items are not issued by Inventory and received here
      const waiting = await client.query("SELECT COUNT(*)::int AS n FROM job_spare_part WHERE job_id = $1 AND drying_req = true AND drying_received_at IS NULL", [jobId]);
      if (waiting.rows[0].n > 0) return bad(409, "Items were requested from Logistic & Stock. Wait until they are issued, then press Receive.");
    }

    let stageNo = job.stageNo;
    if (complete && job.stageNo === job.dryingStageNo) {
      const next = job.dryingStageNo + 1;
      await client.query(`UPDATE job_stage SET status = 'COMPLETED', completed_at = CURRENT_TIMESTAMP, completed_by = $3 WHERE job_id = $1 AND stage_no = $2`, [jobId, job.dryingStageNo, userId]);
      await client.query(`UPDATE job_stage SET status = 'IN_PROGRESS', started_at = CURRENT_TIMESTAMP WHERE job_id = $1 AND stage_no = $2`, [jobId, next]);
      await client.query("UPDATE job SET current_stage_no = $1, updated_at = CURRENT_TIMESTAMP WHERE id = $2", [next, jobId]);
      stageNo = next;
    } else {
      await client.query("UPDATE job SET updated_at = CURRENT_TIMESTAMP WHERE id = $1", [jobId]);
    }
    await client.query("DELETE FROM job_drying_draft WHERE job_id = $1", [jobId]);   // the stage is saved for real: the live draft is not needed any more
    await client.query("COMMIT");
    if (!customerApproved) console.log(`[drying push] ${job.jobNo}: no push (this save was not sent with "customer approved: Yes")`);
    else if (!changedLines.length) console.log(`[drying push] ${job.jobNo}: no push (no new or changed request line; ${reqLines.length} line(s) already with Inventory)`);
    if (customerApproved && changedLines.length) {
      pool.query("UPDATE job_spare_parts SET drying_issued_notified_at = NULL WHERE job_id = $1", [jobId]).catch(() => {});   // a new / changed request: the consultant is told again when it is all issued
      pool.query("INSERT INTO drying_request_event (job_id, job_no, reg_no, body, updated) VALUES ($1, $2, $3, $4, $5)", [jobId, job.jobNo, job.regNo, changedLines.map((x) => x.name).join(", "), wasUpdate]).catch((e) => console.error("drying event:", e.message));   // the alert card (top right)
      notifyStores(job, changedLines.map((x) => x.name), wasUpdate).catch((e) => console.error("drying request push:", e.message));
    }
    // the wash invoice is refreshed AFTER the answer for a plain save / send request (the washer does not wait for it); completing the stage still waits, the next stage needs the invoice
    const syncInvoice = () => syncWashInvoice(jobId, userId).catch((e) => console.error("wash invoice sync:", e.message));
    if (complete) await syncInvoice(); else syncInvoice();
    console.log(`[drying save] ${job.jobNo}: ${Date.now() - t0} ms${complete ? " (completed)" : ""}`);
    return res.json({ message: complete ? "Drying area stage completed" : "Saved", totalCharge: total, currentStageNo: stageNo, stageCompleted: stageNo !== job.stageNo });
  } catch (error) {
    try { await client.query("ROLLBACK"); } catch (_) { /* ignore */ }
    if (error.expose && error.status) return res.status(error.status).json({ message: error.message });   // e.g. not enough stock
    console.error("Error saving the drying check:", error.code, error.message);
    return res.status(500).json({ message: "Server error" });
  } finally {
    client.release();
  }
});

/* PUT /jobs/:id/drying-check/draft  { draft }  -> the form is saved LIVE while the washer works (this stage takes a long time).
   Only the raw form values are stored: no stock is moved, no request is sent, no invoice is changed. Same access rules as the normal save. */
router.put("/jobs/:id/drying-check/draft", authenticateToken, async (req, res) => {
  const jobId = toInt(req.params.id);
  if (!Number.isInteger(jobId)) return res.status(400).json({ message: "Invalid job" });
  const d = req.body?.draft;
  if (!d || typeof d !== "object" || Array.isArray(d)) return res.status(400).json({ message: "Nothing to save" });
  const draft = {
    checked: (Array.isArray(d.checked) ? d.checked : []).map(toInt).filter((n) => Number.isInteger(n)).slice(0, 500),
    fluids: d.fluids && typeof d.fluids === "object" ? d.fluids : {},
    filters: d.filters && typeof d.filters === "object" ? d.filters : {},
    goInspection: d.goInspection === true ? true : d.goInspection === false ? false : null,
  };
  const text = JSON.stringify(draft);
  if (text.length > 8 * 1024 * 1024) return res.status(413).json({ message: "The draft is too large (remove a photo)" });
  try {
    const jr = await pool.query(JOB_SQL, [jobId]);
    const job = jr.rows[0];
    if (!job) return res.status(404).json({ message: "Job not found" });
    if (!job.hasDrying || job.status !== "IN_PROGRESS" || job.stageNo < job.dryingStageNo) return res.status(409).json({ message: "This job is not ready for the drying area stage" });
    const cur = await pool.query("SELECT completed_at FROM job_drying_check WHERE job_id = $1", [jobId]);
    if (cur.rows[0]?.completed_at && !(await isAdminUser(req))) return res.status(403).json({ message: "This stage is completed. Only the administrator can change it." });
    await pool.query(
      `INSERT INTO job_drying_draft (job_id, draft, saved_by, updated_at) VALUES ($1, $2::jsonb, $3, now())
       ON CONFLICT (job_id) DO UPDATE SET draft = EXCLUDED.draft, saved_by = EXCLUDED.saved_by, updated_at = now()`, [jobId, text, currentUserId(req)]);
    return res.json({ message: "Draft saved", savedAt: new Date().toISOString() });
  } catch (error) {
    console.error("Error saving the drying draft:", error.code, error.message);
    return res.status(500).json({ message: "Server error" });
  }
});

/* ================= prices (security: permission "dryingcheck.manage") ================= */
// GET /drying-prices -> { fluids (removed ones too), filters }
router.get("/drying-prices", authenticateToken, requirePermission("dryingcheck.manage"), async (req, res) => {
  try {
    const [f, t] = await Promise.all([
      pool.query(`SELECT id, name, price_per_litre::float AS "pricePerLitre", is_active AS "isActive", sold_loose AS "soldLoose", pack_litres::float AS "packLitres" FROM drying_fluid ORDER BY is_active DESC, sort_order, id`),
      pool.query(`SELECT kind, label, clean_price::float AS "cleanPrice" FROM drying_filter_type ORDER BY sort_order, kind`),
    ]);
    return res.json({ fluids: f.rows, filters: t.rows });
  } catch (error) {
    console.error("drying-prices:", error.code, error.message);
    return res.status(500).json({ message: "Server error" });
  }
});
// POST /drying-fluids { name, pricePerLitre }   (need to add more fluids)
router.post("/drying-fluids", authenticateToken, requirePermission("dryingcheck.manage"), async (req, res) => {
  const name = clean(req.body?.name);
  const price = toMoney(req.body?.pricePerLitre ?? 0);
  if (!name || name.length > 100) return res.status(400).json({ message: "Enter the fluid name" });
  if (Number.isNaN(price)) return res.status(400).json({ message: "Enter a valid price" });
  try {
    await pool.query(
      `INSERT INTO drying_fluid (name, price_per_litre, sort_order) VALUES ($1, $2, COALESCE((SELECT MAX(sort_order) FROM drying_fluid), 0) + 1)
       ON CONFLICT (name) DO UPDATE SET is_active = true, price_per_litre = EXCLUDED.price_per_litre`, [name, price]);
    return res.status(201).json({ message: "Added" });
  } catch (error) {
    console.error("add drying-fluid:", error.code, error.message);
    return res.status(500).json({ message: "Server error" });
  }
});
// PATCH /drying-fluids/:id any of { name, pricePerLitre, isActive }
router.patch("/drying-fluids/:id", authenticateToken, requirePermission("dryingcheck.manage"), async (req, res) => {
  const id = toInt(req.params.id);
  if (!Number.isInteger(id)) return res.status(400).json({ message: "Invalid fluid" });
  const b = req.body || {};
  const sets = [], vals = [];
  const add = (col, v) => { vals.push(v); sets.push(`${col} = $${vals.length}`); };
  if ("name" in b) { const n = clean(b.name); if (!n || n.length > 100) return res.status(400).json({ message: "Enter the fluid name" }); add("name", n); }
  if ("pricePerLitre" in b) { const p = toMoney(b.pricePerLitre); if (Number.isNaN(p)) return res.status(400).json({ message: "Enter a valid price" }); add("price_per_litre", p); }
  if ("isActive" in b) add("is_active", b.isActive === true);
  if ("soldLoose" in b) add("sold_loose", b.soldLoose === true);
  if ("packLitres" in b) { const n = Number(b.packLitres); if (!(n > 0 && n <= 1000)) return res.status(400).json({ message: "Enter the pack size in litres" }); add("pack_litres", Math.round(n * 100) / 100); }
  if (sets.length === 0) return res.status(400).json({ message: "Nothing to change" });
  vals.push(id);
  try {
    const r = await pool.query(`UPDATE drying_fluid SET ${sets.join(", ")} WHERE id = $${vals.length}`, vals);
    if (r.rowCount === 0) return res.status(404).json({ message: "Fluid not found" });
    return res.json({ message: "Saved" });
  } catch (error) {
    if (error.code === "23505") return res.status(409).json({ message: "A fluid with this name already exists" });
    console.error("update drying-fluid:", error.code, error.message);
    return res.status(500).json({ message: "Server error" });
  }
});
// PATCH /drying-filter-types/:kind { cleanPrice }
router.patch("/drying-filter-types/:kind", authenticateToken, requirePermission("dryingcheck.manage"), async (req, res) => {
  const kind = req.params.kind === "AC" ? "AC" : req.params.kind === "AIR" ? "AIR" : null;
  const p = toMoney(req.body?.cleanPrice);
  if (!kind) return res.status(400).json({ message: "Invalid filter" });
  if (Number.isNaN(p)) return res.status(400).json({ message: "Enter a valid price" });
  try {
    await pool.query("UPDATE drying_filter_type SET clean_price = $2 WHERE kind = $1", [kind, p]);
    return res.json({ message: "Saved" });
  } catch (error) {
    console.error("update drying-filter-type:", error.code, error.message);
    return res.status(500).json({ message: "Server error" });
  }
});

/* ================= edit the checklist (security: permission "dryingcheck.manage") ================= */

// GET /departments/:id/drying-items -> every item, removed ones too
router.get("/departments/:id/drying-items", authenticateToken, requirePermission("dryingcheck.manage"), async (req, res) => {
  const id = toInt(req.params.id);
  if (!Number.isInteger(id)) return res.status(400).json({ message: "Invalid department" });
  try {
    const r = await pool.query(
      `SELECT id, group_name AS "groupName", name, is_active AS "isActive", sort_order AS "sortOrder"
         FROM job_drying_item WHERE department_id = $1 ORDER BY is_active DESC, sort_order, id`, [id]);
    return res.json({ items: r.rows });
  } catch (error) {
    console.error("drying-items:", error.code, error.message);
    return res.status(500).json({ message: "Server error" });
  }
});

// POST /departments/:id/drying-items   { name, groupName? }   (a removed item with the same name is brought back)
router.post("/departments/:id/drying-items", authenticateToken, requirePermission("dryingcheck.manage"), async (req, res) => {
  const id = toInt(req.params.id);
  const name = clean(req.body?.name);
  const groupName = clean(req.body?.groupName);
  if (!Number.isInteger(id)) return res.status(400).json({ message: "Invalid department" });
  if (!name) return res.status(400).json({ message: "Enter the item" });
  if (name.length > 300 || (groupName && groupName.length > 100)) return res.status(400).json({ message: "The text is too long" });
  try {
    const dup = await pool.query("SELECT id, is_active FROM job_drying_item WHERE department_id = $1 AND lower(name) = lower($2)", [id, name]);
    if (dup.rowCount > 0) {
      if (dup.rows[0].is_active) return res.status(409).json({ message: "This item is already in the list" });
      await pool.query("UPDATE job_drying_item SET is_active = true, group_name = $2, updated_at = CURRENT_TIMESTAMP WHERE id = $1", [dup.rows[0].id, groupName]);
      return res.status(201).json({ message: "Item added back", id: dup.rows[0].id });
    }
    const r = await pool.query(
      `INSERT INTO job_drying_item (department_id, group_name, name, sort_order)
       VALUES ($1, $2, $3, COALESCE((SELECT MAX(sort_order) FROM job_drying_item WHERE department_id = $1), 0) + 1) RETURNING id`,
      [id, groupName, name]
    );
    return res.status(201).json({ message: "Item added", id: r.rows[0].id });
  } catch (error) {
    console.error("add drying-item:", error.code, error.message);
    return res.status(500).json({ message: "Server error" });
  }
});

// PATCH /drying-items/:id   any of { name, groupName, isActive }   (isActive false = remove)
router.patch("/drying-items/:id", authenticateToken, requirePermission("dryingcheck.manage"), async (req, res) => {
  const id = toInt(req.params.id);
  if (!Number.isInteger(id)) return res.status(400).json({ message: "Invalid item" });
  const b = req.body || {};
  const sets = [];
  const vals = [];
  const add = (col, v) => { vals.push(v); sets.push(`${col} = $${vals.length}`); };
  try {
    const cur = await pool.query("SELECT department_id FROM job_drying_item WHERE id = $1", [id]);
    if (cur.rowCount === 0) return res.status(404).json({ message: "Item not found" });
    if ("name" in b) {
      const name = clean(b.name);
      if (!name) return res.status(400).json({ message: "Enter the item" });
      if (name.length > 300) return res.status(400).json({ message: "The text is too long" });
      const dup = await pool.query("SELECT 1 FROM job_drying_item WHERE department_id = $1 AND lower(name) = lower($2) AND id <> $3", [cur.rows[0].department_id, name, id]);
      if (dup.rowCount > 0) return res.status(409).json({ message: "This item is already in the list" });
      add("name", name);
    }
    if ("groupName" in b) {
      const g = clean(b.groupName);
      if (g && g.length > 100) return res.status(400).json({ message: "The group name is too long" });
      add("group_name", g);
    }
    if ("isActive" in b) add("is_active", b.isActive === true);
    if (sets.length === 0) return res.status(400).json({ message: "Nothing to change" });
    vals.push(id);
    await pool.query(`UPDATE job_drying_item SET ${sets.join(", ")}, updated_at = CURRENT_TIMESTAMP WHERE id = $${vals.length}`, vals);
    return res.json({ message: "Saved" });
  } catch (error) {
    console.error("update drying-item:", error.code, error.message);
    return res.status(500).json({ message: "Server error" });
  }
});

// Inventory > replace item on a Drying Area REQUEST line (drying_key F:<kind> / L:<fluidId>): the filter / fluid of the Drying Area form takes the new item,
// so the form, the invoice and the Extra Job Scope window follow. Runs inside the caller's transaction. -> true when a row was changed
router.applyReplacedItem = async (client, jobId, key, part) => {
  let m;
  if ((m = /^F:(.+)$/.exec(String(key || "")))) {
    const u = await client.query("UPDATE job_drying_filter SET part_id = $3, part_name = $4, price = $5, price_source = 'CATALOG' WHERE job_id = $1 AND kind = $2 AND action = 'REPLACE'", [jobId, m[1], part.id, part.name, part.price]);
    return u.rowCount > 0;
  }
  if ((m = /^L:(\d+)$/.exec(String(key || "")))) {
    const f = (await client.query("SELECT j.litres::float AS litres, d.pack_litres::float AS pack FROM job_drying_fluid j JOIN drying_fluid d ON d.id = j.fluid_id WHERE j.job_id = $1 AND j.fluid_id = $2 AND j.action IS NOT NULL AND j.action <> 'None'", [jobId, Number(m[1])])).rows[0];
    if (!f) return false;
    const amount = itemFluidAmount(f.litres, part.price, part.unit, f.pack);
    const u = await client.query("UPDATE job_drying_fluid SET part_id = $3, part_name = $4, item_price = $5, item_unit = $6, amount = $7 WHERE job_id = $1 AND fluid_id = $2", [jobId, Number(m[1]), part.id, part.name, part.price, part.unit || null, amount]);
    return u.rowCount > 0;
  }
  return false;
};

module.exports = router;