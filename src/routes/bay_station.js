// routes/bay_station.routes.js   (NEW file)
// Bay station: the laptop at ONE bay shows the job that is working in the bay now + the queue of jobs allocated to that bay.
//   A job is in a bay's queue after Team Allocation (Mechanical) / Bay Allocation (Wash) names the bay.
//   "Start work" (on the bay laptop) moves it from the queue to "working now"; "Work finished" frees the bay.
//   Start / finish only record the time in job_bay_work. The job stages are NOT changed by them.
// Mount like customer.routes.js (needs express.json()):   app.use("/api", require("./routes/bay_station.routes"));
// No SQL to run: job_bay_work is created on the first request.
//   A user can be tied to ONE bay (admin_user.bay_id, set in User Management). Such a user sees and works in that bay only:
//   GET /api/bay-station/my-bay -> { bayId }  (null for a normal user); the other routes answer 403 for any other bay / job.
//   GET  /api/bay-station/bays                -> [{ id, name, departmentName, isActive }]   (the bay picker)
//   GET  /api/bay-station/:bayId              -> { bay, current, queue, today }
//   POST /api/bay-station/jobs/:jobId/start   -> the job starts working in its bay (one job at a time per bay)
//   (Start is refused until the Customer Approval stage of the job is completed; the queue rows carry approved: true|false.
//    Then Internal Inspection - 1 must be completed too: queue rows carry needsInspection; the laptop opens the inspection window on Start and starts the work when it is completed.)
//   POST /api/bay-station/jobs/:jobId/finish  -> the work in the bay is finished, the bay is free again
//   POST /api/bay-station/jobs/:jobId/hold    -> body { reason }: the working job is put on hold, the bay is free for another job
//   POST /api/bay-station/jobs/:jobId/remind-stores -> PUSH notification to every user of the Inventory / stores pages: "these parts of job X are not issued yet"
//        (same push service as the Sales Invoice notification: ./push*.js exporting sendPushToUser). At most one per job every 10 minutes.
//        Users = roles that have the /inventory (or /spare-parts) menu ticked. Override with STORES_PUSH_MENU_IDS=12,13 in .env; click opens STORES_PUSH_URL (default the menu's route).
//   POST /api/bay-station/jobs/:jobId/repairs/:itemId  -> body { done: true|false }: a repair line is marked done / not done
//   POST /api/bay-station/jobs/:jobId/parts/:partId    -> body { used: true|false|null }: an issued spare part was used / not used (null = clear)
//   (Work finished needs every issued part marked used / not used; unfinished repair lines are only warned about on the screen.)
//   POST /api/bay-station/jobs/:jobId/resume  -> an on-hold job works again (only while no other job is working in the bay)
// GET /bay-station/:bayId also returns  held: [...]  (the on-hold jobs of the bay, with holdReason / holdAt)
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
if (!pool || !authenticateToken) throw new Error("bay_station: the db / auth middleware path is wrong (check the two require lines at the top)");

const currentUserId = (req) => {
  const n = Number(req.user?.user_id ?? req.user?.id);
  return Number.isInteger(n) ? n : null;
};
const toInt = (v) => {
  const n = Number(String(v ?? "").trim());
  return Number.isInteger(n) ? n : NaN;
};

// A job whose Job End is done has status COMPLETED, but while a later stage the department uses is still open it counts as in progress
// (the same rule as the Jobs tables). Needs the aliases j (job) and d (department).
const TAIL_OPEN = `(j.status = 'COMPLETED' AND EXISTS (SELECT 1 FROM job_stage ts WHERE ts.job_id = j.id AND ts.status <> 'COMPLETED' AND ts.stage_no IN (
       CASE WHEN COALESCE((to_jsonb(d)->>'has_handover_check')::boolean, false) THEN (to_jsonb(d)->>'handover_check_stage_no')::int END)))`;   // only Handover Readiness keeps a completed job in progress
const OPEN_NOW = `(j.status = 'IN_PROGRESS' OR ${TAIL_OPEN})`;

let ready = null;
// Parts the customer supplies himself or that were marked "Not used" in Customer Approval are not our work: hide them from the bays
let hideReady = null;
const hideProvided = () => (hideReady ||= pool.query("ALTER TABLE job_customer_approval ADD COLUMN IF NOT EXISTS unused_parts jsonb")
  .then(() => true).catch(() => false));
const providedSql = (alias) => `AND NOT EXISTS (SELECT 1 FROM job_customer_approval cp_ WHERE cp_.job_id = ${alias}.job_id AND cp_.parts_by = 'CLIENT'
    AND (COALESCE(cp_.client_parts, '[]'::jsonb) @> to_jsonb(${alias}.id) OR COALESCE(cp_.unused_parts, '[]'::jsonb) @> to_jsonb(${alias}.id)))`;

const ensure = () => (ready ||= pool.query(`
  CREATE TABLE IF NOT EXISTS job_bay_work (
    job_id      INTEGER PRIMARY KEY REFERENCES job (id) ON DELETE CASCADE,
    bay_id      INTEGER,
    started_at  TIMESTAMP,
    started_by  INTEGER,
    finished_at TIMESTAMP,
    finished_by INTEGER
  );
  ALTER TABLE job_bay_work ADD COLUMN IF NOT EXISTS on_hold_at  TIMESTAMP;
  ALTER TABLE job_bay_work ADD COLUMN IF NOT EXISTS hold_reason TEXT;
  ALTER TABLE job_bay_work ADD COLUMN IF NOT EXISTS held_by     INTEGER;
  ALTER TABLE job_bay_work ADD COLUMN IF NOT EXISTS held_seconds INTEGER NOT NULL DEFAULT 0;
  ALTER TABLE admin_user ADD COLUMN IF NOT EXISTS bay_id INTEGER;
  CREATE TABLE IF NOT EXISTS job_bay_repair_done (
    job_id  INTEGER NOT NULL REFERENCES job (id) ON DELETE CASCADE,
    item_id INTEGER NOT NULL,
    done_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
    done_by INTEGER,
    PRIMARY KEY (job_id, item_id)
  );
  CREATE TABLE IF NOT EXISTS job_bay_part_use (
    job_id    INTEGER NOT NULL REFERENCES job (id) ON DELETE CASCADE,
    part_id   INTEGER NOT NULL,
    used      BOOLEAN NOT NULL,
    marked_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
    marked_by INTEGER,
    PRIMARY KEY (job_id, part_id)
  );
  CREATE TABLE IF NOT EXISTS job_part_reminder (
    id       SERIAL PRIMARY KEY,
    job_id   INTEGER NOT NULL REFERENCES job (id) ON DELETE CASCADE,
    bay_id   INTEGER,
    sent_by  INTEGER,
    sent_at  TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
    sms_sent BOOLEAN NOT NULL DEFAULT false,
    message  TEXT
  );
  ALTER TABLE job_part_reminder ADD COLUMN IF NOT EXISTS notified INTEGER NOT NULL DEFAULT 0;
  CREATE INDEX IF NOT EXISTS job_part_reminder_job_idx ON job_part_reminder (job_id, sent_at DESC);
  CREATE INDEX IF NOT EXISTS job_bay_work_bay_idx ON job_bay_work (bay_id, finished_at);`).catch((e) => { ready = null; throw e; }));

// the bay this user is tied to (null = a normal user who can pick any bay)
const lockedBayOf = async (req) => {
  await ensure();
  const id = currentUserId(req);
  if (id == null) return null;
  const r = await pool.query("SELECT bay_id FROM admin_user WHERE id = $1", [id]);
  const b = Number(r.rows[0]?.bay_id);
  return Number.isInteger(b) && b > 0 ? b : null;
};
// for the routes of one job: a bay user may only touch the jobs of his / her own bay
const jobLock = async (req, res, next) => {
  try {
    const lock = await lockedBayOf(req);
    if (lock == null) return next();
    const jobId = toInt(req.params.jobId);
    if (!Number.isInteger(jobId) || (await bayOfJob(jobId)) !== lock) return res.status(403).json({ message: "This job is not in your bay" });
    return next();
  } catch (e) { console.error("bay station lock:", e); return res.status(500).json({ message: "Server error" }); }
};

// the jobs allocated to a bay (team allocation + bay allocation), with everything the station shows
const ALLOC = {
  team: `SELECT job_id, bay_id, team_name, team_leader_name AS leader_name, ppe_used AS ppe, vehicle_protection_applied AS protection, created_at AS allocated_at FROM job_team_allocation`,
  wash: `SELECT job_id, bay_id, NULL::text AS team_name, NULL::text AS leader_name, NULL::boolean AS ppe, NULL::boolean AS protection, created_at AS allocated_at FROM job_bay_allocation`,
};
// Customer Approval (department.has_customer_approval / customer_approval_stage_no): the job can start in the bay only after that stage is completed
// (completing it moves the job to a later stage). Departments without the stage are always "approved". Needs the alias d = department and j = job.
const APPROVED = `(NOT COALESCE((to_jsonb(d)->>'has_customer_approval')::boolean, false)
                   OR NULLIF(to_jsonb(d)->>'customer_approval_stage_no', '') IS NULL
                   OR j.current_stage_no > (to_jsonb(d)->>'customer_approval_stage_no')::int)`;

// "Internal Inspection - 1" is the stage right after Customer Approval. It is completed on the bay laptop when Start is pressed:
// while the job is still AT that stage (current_stage_no <= internal_inspection_stage_no) the inspection checklist is pending.
// SWITCH: Internal Inspection - 1 on the bay laptop is OFF for now. To use it again set  BAY_REQUIRE_INSPECTION=true  in the backend .env and restart.
const REQUIRE_INSPECTION = String(process.env.BAY_REQUIRE_INSPECTION || "").toLowerCase() === "true";
const INSPECTION_PENDING = !REQUIRE_INSPECTION ? "false" : `(COALESCE((to_jsonb(d)->>'has_internal_inspection')::boolean, false)
                   AND NULLIF(to_jsonb(d)->>'internal_inspection_stage_no', '') IS NOT NULL
                   AND j.current_stage_no <= (to_jsonb(d)->>'internal_inspection_stage_no')::int)`;

// Wash: "Vehicle Job Inspection" (job check stage) is completed on the bay laptop when Start is pressed, not by the consultant.
// Pending while the job is AT that stage (department.has_job_check / job_check_stage_no).
const JOBCHECK_PENDING = `(COALESCE((to_jsonb(d)->>'has_job_check')::boolean, false)
                   AND NULLIF(to_jsonb(d)->>'job_check_stage_no', '') IS NOT NULL
                   AND j.current_stage_no = (to_jsonb(d)->>'job_check_stage_no')::int)`;

// Wash: "Team Self-Inspection" (team check stage) is completed on the bay laptop when Work finished is pressed, before the bay is freed.
// Pending while the job is AT that stage (department.has_team_check / team_check_stage_no).
const TEAMCHECK_PENDING = `(COALESCE((to_jsonb(d)->>'has_team_check')::boolean, false)
                   AND NULLIF(to_jsonb(d)->>'team_check_stage_no', '') IS NOT NULL
                   AND j.current_stage_no = (to_jsonb(d)->>'team_check_stage_no')::int)`;

// Mechanical: "Team Self-Inspection" (team inspection stage, after Job Activation) is completed on the bay laptop when Work finished is pressed.
// Pending while the job is AT that stage (department.has_team_inspection / team_inspection_stage_no).
const TEAMINSP_PENDING = `(COALESCE((to_jsonb(d)->>'has_team_inspection')::boolean, false)
                   AND NULLIF(to_jsonb(d)->>'team_inspection_stage_no', '') IS NOT NULL
                   AND j.current_stage_no = (to_jsonb(d)->>'team_inspection_stage_no')::int)`;

// Job Activation (consultant, right after Customer Approval): the job can start in the bay only after the activation is done.
const ACTIVATED = `(NOT COALESCE((to_jsonb(d)->>'has_job_activation')::boolean, false)
                   OR EXISTS (SELECT 1 FROM job_activation ja WHERE ja.job_id = j.id AND ja.activated_at IS NOT NULL))`;
// Wash (department.requires_initial_approval): the job can start in the bay only after "Yes, start the job" (Stage 4 A: job_complaint.start_confirmed_at) was pressed
const STARTED = `(NOT COALESCE((to_jsonb(d)->>'requires_initial_approval')::boolean, false)
                  OR EXISTS (SELECT 1 FROM job_complaint jc WHERE jc.job_id = j.id AND jc.start_confirmed_at IS NOT NULL))`;
// ready = start confirmed AND approved AND activated; waitingFor says which one is missing
const READY = `(${STARTED} AND ${APPROVED} AND ${ACTIVATED})`;
const WAITING_FOR = `(CASE WHEN NOT ${STARTED} THEN 'start' WHEN NOT ${APPROVED} THEN 'approval' WHEN NOT ${ACTIVATED} THEN 'activation' ELSE NULL END)`;

const JOBS_SQL = (alloc) => `
  SELECT x.job_id AS "jobId", x.bay_id AS "bayId", x.team_name AS "teamName", x.leader_name AS "leaderName", x.ppe, x.protection, x.allocated_at AS "allocatedAt",
         j.job_no AS "jobNo", j.reg_no AS "regNo", j.current_stage_no AS "stageNo", m.name AS "stageName", j.customer_matter AS matter,
         (SELECT count(*)::int FROM job_stage s WHERE s.job_id = j.id) AS "totalStages",
         (SELECT count(*)::int FROM job_stage s WHERE s.job_id = j.id AND s.status = 'COMPLETED') AS "doneStages",
         c.customer_name AS "customerName", c.contact_number AS "contactNumber",
         trim(concat(u.first_name, ' ', u.last_name)) AS "consultantName", u.mobile AS "consultantMobile",
         v.vehicle_type AS "vehicleType", v.year_of_manufacture AS year, v.colour, v.mileage_km AS mileage,
         w.started_at AS "startedAt", w.on_hold_at AS "holdAt", w.hold_reason AS "holdReason", COALESCE(w.held_seconds, 0) AS "heldSeconds",
         ${READY} AS approved, ${WAITING_FOR} AS "waitingFor", (${READY} AND ${INSPECTION_PENDING}) AS "needsInspection", (${READY} AND ${JOBCHECK_PENDING}) AS "needsJobCheck", (w.started_at IS NOT NULL AND ${TEAMCHECK_PENDING}) AS "needsTeamCheck", (w.started_at IS NOT NULL AND ${TEAMINSP_PENDING}) AS "needsTeamInsp"
    FROM (${alloc}) x
    JOIN job j ON j.id = x.job_id
    JOIN customer c ON c.id = j.customer_id
    LEFT JOIN department d ON d.id = j.department_id
    LEFT JOIN job_stage_master m ON m.stage_no = j.current_stage_no
    LEFT JOIN admin_user u ON u.id = j.consultant_id
    LEFT JOIN customer_vehicle v ON v.id = j.vehicle_id
    LEFT JOIN job_bay_work w ON w.job_id = j.id
   WHERE x.bay_id = $1 AND ${OPEN_NOW} AND w.finished_at IS NULL
   ORDER BY x.allocated_at, x.job_id`;
// Wash estimate: the Customer Concern recording saves "Estimated Time to Wash" and "Estimated Time to Drying and Vacuum" as decimal hours on job_complaint.
// The column names are found at run time (any column with "wash" / "dry" in its name, e.g. est_wash_hours / est_dry_hours), so no name is guessed here.
const washDry = (row) => {
  const h = (re) => { const k = Object.keys(row || {}).find((x) => re.test(x) && !/(^id$|job_id|_by$|_at$|option)/i.test(x)); return k ? Number(row[k]) || 0 : 0; };
  return { washMin: Math.round(h(/wash/i) * 60), dryMin: Math.round(h(/dry|vacuum/i) * 60) };
};
const jobsOfBay = async (bayId) => {
  const run = (alloc, label) => pool.query(JOBS_SQL(alloc), [bayId]).then((r) => r.rows).catch((e) => { console.error(`bay station (${label}):`, e.message); return []; });
  const [a, b] = await Promise.all([run(ALLOC.team, "team allocation"), run(ALLOC.wash, "bay allocation")]);
  return [...a, ...b].sort((p, q) => new Date(p.allocatedAt) - new Date(q.allocatedAt));
};

// which bay a job is allocated to (null = none)
const bayOfJob = async (jobId) => {
  for (const [t, label] of [["job_team_allocation", "team"], ["job_bay_allocation", "wash"]]) {
    try {
      const r = await pool.query(`SELECT bay_id FROM ${t} WHERE job_id = $1`, [jobId]);
      if (r.rows[0]?.bay_id) return Number(r.rows[0].bay_id);
    } catch (e) { console.error(`bay station (${label}):`, e.message); }
  }
  return null;
};

// which bay is this user tied to?
router.get("/bay-station/my-bay", authenticateToken, async (req, res) => {
  try { return res.json({ bayId: await lockedBayOf(req) }); }
  catch (e) { console.error("bay station my-bay:", e.message); return res.status(500).json({ message: "Server error" }); }
});

router.get("/bay-station/bays", authenticateToken, async (req, res) => {
  try {
    const lock = await lockedBayOf(req);
    const r = await pool.query(
      `SELECT b.id, b.name, b.is_active AS "isActive", d.id AS "departmentId", d.name AS "departmentName"
         FROM department_bay b JOIN department d ON d.id = b.department_id WHERE d.is_active AND ($1::int IS NULL OR b.id = $1) ORDER BY d.sort_order, d.id, b.sort_order, b.id`, [lock]);
    return res.json(r.rows);
  } catch (e) { console.error("bay station bays:", e.message); return res.status(500).json({ message: "Server error" }); }
});

// GET /bay-station/job-status?ids=1,2,3 -> { "1": { bayName, state: "WAITING" | "WORKING" | "HOLD", since, holdReason }, ... }
// Jobs sent to a bay that the bay has not finished yet (the Jobs table shows a badge until the bay finishes). Jobs without a bay / already finished are left out.
router.get("/bay-station/job-status", authenticateToken, async (req, res) => {
  const ids = [...new Set(String(req.query.ids || "").split(",").map((x) => Number(x)).filter((n) => Number.isInteger(n) && n > 0))].slice(0, 200);
  if (ids.length === 0) return res.json({});
  try {
    await ensure();
    const r = await pool.query(
      `SELECT a.job_id AS "jobId", a.bay_name AS "bayName", a.updated_at AS "allocatedAt", w.started_at AS "startedAt", w.on_hold_at AS "holdAt", w.hold_reason AS "holdReason"
         FROM job_bay_allocation a LEFT JOIN job_bay_work w ON w.job_id = a.job_id
        WHERE a.job_id = ANY($1::int[]) AND w.finished_at IS NULL`, [ids]);
    const out = {};
    r.rows.forEach((x) => {
      out[x.jobId] = { bayName: x.bayName, state: x.holdAt ? "HOLD" : x.startedAt ? "WORKING" : "WAITING", since: x.holdAt || x.startedAt || x.allocatedAt, holdReason: x.holdReason || null };
    });
    return res.json(out);
  } catch (e) { console.error("bay job status:", e.code, e.message); return res.status(500).json({ message: "Server error" }); }
});

router.get("/bay-station/:bayId", authenticateToken, async (req, res) => {
  const bayId = toInt(req.params.bayId);
  if (!Number.isInteger(bayId)) return res.status(400).json({ message: "Invalid bay" });
  try {
    await ensure();
    const lock = await lockedBayOf(req);
    if (lock != null && lock !== bayId) return res.status(403).json({ message: "You can only open your own bay" });
    const bay = (await pool.query(`SELECT b.id, b.name, b.is_active AS "isActive", d.name AS "departmentName" FROM department_bay b JOIN department d ON d.id = b.department_id WHERE b.id = $1`, [bayId])).rows[0];
    if (!bay) return res.status(404).json({ message: "Bay not found" });
    const rows = await jobsOfBay(bayId);
    const current = rows.find((r) => r.startedAt && !r.holdAt) || null;
    const held = rows.filter((r) => r.startedAt && r.holdAt).sort((p, q) => new Date(p.holdAt) - new Date(q.holdAt));
    const queue = rows.filter((r) => !r.startedAt);
    // Wash: the estimated wash time (Customer Concern recording) of every job in this bay, also for the waiting ones
    if (/wash/i.test(bay.departmentName || "") && rows.length) {
      try {
        const e = await pool.query(`SELECT job_id AS "jobId", to_jsonb(c) AS j FROM job_complaint c WHERE job_id = ANY($1::int[])`, [rows.map((r) => r.jobId)]);
        const by = new Map(e.rows.map((x) => { const w = washDry(x.j); return [x.jobId, w.washMin + w.dryMin]; }));
        for (const r of rows) r.estMinutes = by.get(r.jobId) || 0;
      } catch (err) { console.error("bay station wash estimate:", err.message); }
    } else if (rows.length) {
      // Mechanical etc.: the "Estimated Time of Repair" of the Customer Approval stage (hours + days; one working day = 8 hours)
      try {
        const e = await pool.query(`SELECT job_id AS "jobId", COALESCE(est_hours, 0)::float AS h, COALESCE(est_days, 0)::float AS d FROM job_customer_approval WHERE job_id = ANY($1::int[])`, [rows.map((r) => r.jobId)]);
        const by = new Map(e.rows.map((x) => [x.jobId, Math.round(x.h * 60 + x.d * 8 * 60)]));
        for (const r of rows) r.estMinutes = by.get(r.jobId) || 0;
      } catch (err) { console.error("bay station estimate:", err.message); }
    }
    if (current) {
      // the Team Self-Inspection job card note (when that stage exists)
      current.jobCardNote = (await pool.query("SELECT job_card_note AS n FROM job_team_inspection WHERE job_id = $1", [current.jobId]).then((r) => r.rows[0]?.n || null).catch(() => null));
      // what the Vehicle Job Inspection found: test run, faults, identified faults, root causes and the scanner report files
      current.inspection = await (async () => {
        try {
          const [h, it, f] = await Promise.all([
            pool.query(`SELECT test_run AS "testRun", faults_found AS "faultsFound" FROM job_inspection WHERE job_id = $1`, [current.jobId]),
            pool.query(`SELECT kind, description FROM job_inspection_item WHERE job_id = $1 ORDER BY kind, sort_order, id`, [current.jobId]),
            pool.query(`SELECT file_name AS "fileName", file_url AS "fileUrl" FROM job_inspection_file WHERE job_id = $1 ORDER BY id`, [current.jobId]).catch(() => ({ rows: [] })),
          ]);
          const of = (k) => it.rows.filter((r) => r.kind === k && String(r.description || "").trim()).map((r) => r.description);
          const x = { testRun: h.rows[0]?.testRun || null, faultsFound: h.rows[0]?.faultsFound ?? null, faults: of("FAULT"), identifiedFaults: of("IDENTIFIED_FAULT"), rootCauses: of("ROOT_CAUSE"), scannerFiles: f.rows };
          const empty = !x.testRun && x.faultsFound == null && !x.faults.length && !x.identifiedFaults.length && !x.rootCauses.length && !x.scannerFiles.length;
          return empty ? null : x;
        } catch (e) { console.error("bay station inspection:", e.message); return null; }
      })();
      // Wash: what the customer asked for in "Customer Concern recording" (concern text, wash type, time to wash, drying ...). No prices on the bay laptop.
      current.isWash = /wash/i.test(bay.departmentName || "");   // no repair list / spare parts on a wash bay
      current.concern = null;
      if (/wash/i.test(bay.departmentName || "")) {
        try {
          const cr = (await pool.query(`SELECT c.id, c.complaint, c.remarks, c.vehicle_pass_issued AS "vehiclePass", c.initial_customer_approval AS "approval", to_jsonb(c) AS j FROM job_complaint c WHERE c.job_id = $1`, [current.jobId])).rows[0];
          if (cr) {
            const op = await pool.query(`SELECT list_title AS "list", group_name AS "group", option_name AS name FROM job_complaint_option WHERE job_complaint_id = $1 ORDER BY id`, [cr.id]);
            // estimated wash time = the times chosen ("Time to wash 1 Hrs", "Drying and vacuum 30 Min")
            const mins = (n) => { const m = String(n || "").match(/(\d+(?:\.\d+)?)\s*(hours?|hrs?|h|minutes?|mins?|m)\b/i); return m ? (/^h/i.test(m[2]) ? Number(m[1]) * 60 : Number(m[1])) : 0; };
            const w = washDry(cr.j);
            let estMinutes = w.washMin + w.dryMin;
            if (!estMinutes) estMinutes = Math.round(op.rows.filter((o) => /(time|dry)/i.test(o.list || "") || /^\s*\d+(\.\d+)?\s*(hrs?|hours?|mins?|minutes?)/i.test(o.name || "")).reduce((s, o) => s + mins(o.name), 0));   // old data: times typed as options
            current.concern = { estMinutes, washMin: w.washMin, dryMin: w.dryMin, complaint: cr.complaint || "", remarks: cr.remarks || "", vehiclePass: !!cr.vehiclePass, approval: cr.approval, options: op.rows };
          }
        } catch (e) { console.error("bay station concern:", e.message); }
      }
      // what to repair (active repair lines) and which spare parts to fit - no prices on the bay laptop
      current.repairs = (await pool.query(
        `SELECT r.id, r.description, r.repair_type AS "repairType", COALESCE(r.qty, 1)::int AS qty,
                EXISTS (SELECT 1 FROM job_bay_repair_done d WHERE d.job_id = r.job_id AND d.item_id = r.id) AS done,
                (SELECT d.done_at FROM job_bay_repair_done d WHERE d.job_id = r.job_id AND d.item_id = r.id) AS "doneAt"
           FROM job_repair_item r WHERE r.job_id = $1 AND r.status = 'ACTIVE' AND NOT COALESCE((to_jsonb(r)->>'invoice_removed')::boolean, false) ORDER BY r.id`, [current.jobId])
        .then((r) => r.rows).catch((e) => { console.error("bay station repairs:", e.message); return []; }));
      // issue status comes from the stock module (add_job_parts_stock.sql): reserved / issued / returned quantities of each line
      // the parts the CUSTOMER brings are shown too (badge "Customer's part", nothing to issue); the ones marked "Not used" in Customer Approval stay hidden
      const okHide = await hideProvided();
      const cpx = (col) => `EXISTS (SELECT 1 FROM job_customer_approval cp_ WHERE cp_.job_id = job_spare_part.job_id AND cp_.parts_by = 'CLIENT' AND COALESCE(cp_.${col}, '[]'::jsonb) @> to_jsonb(job_spare_part.id))`;
      const hide = okHide ? `AND NOT ${cpx("unused_parts")}` : "";
      const SP = (cols) => pool.query(`SELECT id, name, brand, quality, qty, stock_status AS stock, note${cols}, ${okHide ? cpx("client_parts") : "false"} AS "byCustomer", (SELECT u.used FROM job_bay_part_use u WHERE u.job_id = job_spare_part.job_id AND u.part_id = job_spare_part.id) AS used FROM job_spare_part WHERE job_id = $1 AND qty > 0 ${hide} ORDER BY id`, [current.jobId]).then((r) => r.rows);
      current.spares = await SP(`, COALESCE(reserved_qty, 0)::float AS reserved, COALESCE(issued_qty, 0)::float AS issued, COALESCE(returned_qty, 0)::float AS returned`)
        .catch(() => SP(`, 0::float AS reserved, 0::float AS issued, 0::float AS returned`))   // the stock columns do not exist yet
        .catch((e) => { console.error("bay station spares:", e.message); return []; });
      // third-party quotation items the CUSTOMER brings (Customer Approval > Spare Parts Provided by; stored as the negative id of the quotation): listed as "Customer's part"
      const cq = await pool.query(
        `SELECT q.id, q.description, q.qty::float AS qty FROM job_spare_quote q
          WHERE q.job_id = $1
            AND EXISTS (SELECT 1 FROM job_customer_approval cp_ WHERE cp_.job_id = q.job_id AND cp_.parts_by = 'CLIENT' AND COALESCE(cp_.client_parts, '[]'::jsonb) @> to_jsonb((-q.id)::int))
            AND NOT EXISTS (SELECT 1 FROM job_customer_approval cp_ WHERE cp_.job_id = q.job_id AND cp_.parts_by = 'CLIENT' AND COALESCE(cp_.unused_parts, '[]'::jsonb) @> to_jsonb((-q.id)::int))
          ORDER BY q.id`, [current.jobId]).then((r) => r.rows).catch(() => []);
      current.spares = [...(current.spares || []), ...cq.map((q) => ({ id: -q.id, name: q.description || "Customer's item", brand: null, quality: null, qty: q.qty || 1, stock: null, note: null, byCustomer: true, reserved: 0, issued: 0, returned: 0, used: null }))];
    }
    if (current) {
      // Extra Job Scope work the CUSTOMER APPROVED (repairs / other items + spare parts) for this job: shown in its own card on the bay screen
      current.extraWork = await (async () => {
        try {
          const root = (await pool.query(
            `WITH RECURSIVE up AS (SELECT id, source_job_id, 0 AS depth FROM job WHERE id = $1 UNION ALL SELECT j.id, j.source_job_id, up.depth + 1 FROM job j JOIN up ON j.id = up.source_job_id WHERE up.depth < 10)
             SELECT id FROM up WHERE source_job_id IS NULL ORDER BY depth LIMIT 1`, [current.jobId]).catch(() => ({ rows: [] }))).rows[0]?.id || current.jobId;
          const mine = (c) => `(${c} = $2 OR (${c} IS NULL AND $1::int = $2::int))`;   // added in the window of THIS job (a root job has no added_from_job)
          const [parts, repairs] = await Promise.all([
            pool.query(`SELECT id, name, brand, quality, qty::float AS qty, stock_status AS stock, COALESCE(reserved_qty, 0)::float AS reserved, COALESCE(issued_qty, 0)::float AS issued, COALESCE(returned_qty, 0)::float AS returned
                          FROM job_spare_part WHERE job_id = $1 AND from_invoice AND qty > 0 AND ${mine("added_from_job")} ORDER BY id`, [root, current.jobId]).then((r) => r.rows),
            pool.query(`SELECT l.id, l.description, l.kind, l.qty::float AS qty FROM invoice_line l JOIN invoice i ON i.id = l.invoice_id
                         WHERE i.job_id = $1 AND l.source = 'MANUAL' AND l.extra_work AND l.kind <> 'PART' AND ${mine("l.added_from_job")} ORDER BY l.id`, [root, current.jobId]).then((r) => r.rows),
          ]);
          return { parts, repairs };
        } catch (e) { console.error("bay station extra work:", e.message); return { parts: [], repairs: [] }; }
      })();
    }
    if (current) current.reminderAt = (await pool.query("SELECT max(sent_at) AS t FROM job_part_reminder WHERE job_id = $1", [current.jobId]).then((r) => r.rows[0]?.t || null).catch(() => null));
    const t = (await pool.query(
      `SELECT count(*)::int AS done, COALESCE(round(avg(GREATEST(extract(epoch FROM (finished_at - started_at)) - held_seconds, 0) / 60))::int, 0) AS "avgMinutes"
         FROM job_bay_work WHERE bay_id = $1 AND started_at IS NOT NULL AND finished_at::date = CURRENT_DATE`, [bayId])).rows[0];
    return res.json({ bay, current, queue, held, today: { done: t.done, avgMinutes: t.avgMinutes, queued: queue.length } });
  } catch (e) { console.error("bay station:", e); return res.status(500).json({ message: "Server error" }); }
});

router.post("/bay-station/jobs/:jobId/start", authenticateToken, jobLock, async (req, res) => {
  const jobId = toInt(req.params.jobId);
  if (!Number.isInteger(jobId)) return res.status(400).json({ message: "Invalid job" });
  const client = await pool.connect();
  try {
    await ensure();
    const bayId = await bayOfJob(jobId);
    if (!bayId) return res.status(409).json({ message: "This job is not allocated to a bay" });
    await client.query("BEGIN");
    await client.query("SELECT pg_advisory_xact_lock($1)", [bayId]);   // two laptops pressing Start at the same time
    const open = await client.query(
      `SELECT j.id, ${READY} AS approved, ${WAITING_FOR} AS "waitingFor", ${INSPECTION_PENDING} AS "needsInspection", ${JOBCHECK_PENDING} AS "needsJobCheck" FROM job j LEFT JOIN department d ON d.id = j.department_id WHERE j.id = $1 AND ${OPEN_NOW}`, [jobId]);
    if (open.rowCount === 0) { await client.query("ROLLBACK"); return res.status(409).json({ message: "This job is not in progress" }); }
    if (!open.rows[0].approved) { await client.query("ROLLBACK"); return res.status(409).json({ message: open.rows[0].waitingFor === "start" ? "This job has not been started yet. It can start in the bay after \"Yes, start the job\" is confirmed in the Customer Concern recording." : open.rows[0].waitingFor === "activation" ? "The Job Activation stage of this job is not completed yet. The job can start in the bay after the consultant activates it." : "The Customer Approval stage of this job is not completed yet. The job can start in the bay after the customer approves." }); }
    if (open.rows[0].needsInspection) { await client.query("ROLLBACK"); return res.status(409).json({ code: "INSPECTION_PENDING", message: "Complete the Internal Inspection - 1 stage of this job first." }); }
    if (open.rows[0].needsJobCheck) { await client.query("ROLLBACK"); return res.status(409).json({ code: "JOBCHECK_PENDING", message: "Complete the Vehicle Job Inspection of this job first." }); }
    const busy = await client.query(
      `SELECT j.job_no FROM job_bay_work w JOIN job j ON j.id = w.job_id LEFT JOIN department d ON d.id = j.department_id
        WHERE w.bay_id = $1 AND w.started_at IS NOT NULL AND w.finished_at IS NULL AND w.on_hold_at IS NULL AND w.job_id <> $2 AND ${OPEN_NOW} LIMIT 1`, [bayId, jobId]);
    if (busy.rowCount > 0) { await client.query("ROLLBACK"); return res.status(409).json({ message: `${busy.rows[0].job_no} is still working in this bay. Finish it first.` }); }
    const cur = (await client.query("SELECT started_at, finished_at, on_hold_at FROM job_bay_work WHERE job_id = $1", [jobId])).rows[0];
    if (cur?.on_hold_at && !cur.finished_at) { await client.query("ROLLBACK"); return res.status(409).json({ message: "This job is on hold. Use Resume." }); }
    if (cur?.finished_at) { await client.query("ROLLBACK"); return res.status(409).json({ message: "The work of this job in the bay is already finished" }); }
    await client.query(
      `INSERT INTO job_bay_work (job_id, bay_id, started_at, started_by) VALUES ($1, $2, CURRENT_TIMESTAMP, $3)
       ON CONFLICT (job_id) DO UPDATE SET bay_id = EXCLUDED.bay_id, started_at = COALESCE(job_bay_work.started_at, CURRENT_TIMESTAMP), started_by = COALESCE(job_bay_work.started_by, EXCLUDED.started_by)`,
      [jobId, bayId, currentUserId(req)]);
    await client.query("COMMIT");
    return res.json({ message: "Work started" });
  } catch (e) {
    try { await client.query("ROLLBACK"); } catch (_) { /* ignore */ }
    console.error("bay station start:", e); return res.status(500).json({ message: "Server error" });
  } finally { client.release(); }
});

// "Your vehicle's work is finished" SMS to the customer (template workFinished in Settings > SMS; same SMS service as the other customer messages)
const smsSvc = tryLoad(["../services/sms.service", "./sms.service", "../sms.service"]);
// SWITCH: the customer SMS on "Work finished" is OFF. To send it again set  BAY_FINISH_SMS=true  in the backend .env and restart.
const FINISH_SMS = String(process.env.BAY_FINISH_SMS || "").toLowerCase() === "true";
const notifyCustomerFinished = async (jobId) => {
  if (!FINISH_SMS) return;
  try {
    if (!smsSvc?.sendSms || !smsSvc?.renderSms) { console.error("bay station finish sms: services/sms.service was not found"); return; }
    smsSvc.setPool?.(pool);
    const r = await pool.query(`SELECT j.job_no AS "jobNo", j.reg_no AS "regNo", c.contact_number AS phone,
              COALESCE((SELECT (to_jsonb(d)->>'requires_initial_approval')::boolean FROM department d WHERE d.id = j.department_id), false) AS "isWash"
       FROM job j JOIN customer c ON c.id = j.customer_id WHERE j.id = $1`, [jobId]);
    const x = r.rows[0];
    if (!x || !String(x.phone || "").trim()) return;
    const kind = x.isWash ? "workFinishedWash" : "workFinished";   // Wash has its own wording
    const text = await smsSvc.renderSms(kind, { regNo: x.regNo, jobNo: x.jobNo });
    const out = await smsSvc.sendSms(x.phone, text, { kind });
    if (out?.sent) console.log("work finished sms sent to", out.to); else console.error("work finished sms not sent:", out?.error || "unknown error");
  } catch (e) { console.error("work finished sms:", e.message); }
};
// PUSH notification to the consultant of the job: the bay finished the work and the team completed the Team Self-Inspection on the Bay board (click opens BAY_FINISH_PUSH_URL, default the department page, e.g. /wash)
const notifyConsultantFinished = async (jobId) => {
  try {
    const r = await pool.query(
      `SELECT j.job_no AS "jobNo", j.reg_no AS "regNo", j.consultant_id AS "consultantId",
              (SELECT b.name FROM department_bay b JOIN job_bay_work w ON w.bay_id = b.id WHERE w.job_id = j.id) AS bay,
              d.name AS dept, (SELECT m.name FROM job_stage_master m WHERE m.stage_no = j.current_stage_no) AS "nextStage",
              ((COALESCE((to_jsonb(d)->>'has_team_check')::boolean, false) AND NULLIF(to_jsonb(d)->>'team_check_stage_no', '') IS NOT NULL AND j.current_stage_no > (to_jsonb(d)->>'team_check_stage_no')::int)
               OR (COALESCE((to_jsonb(d)->>'has_team_inspection')::boolean, false) AND NULLIF(to_jsonb(d)->>'team_inspection_stage_no', '') IS NOT NULL AND j.current_stage_no > (to_jsonb(d)->>'team_inspection_stage_no')::int)) AS "teamDone"
         FROM job j LEFT JOIN department d ON d.id = j.department_id WHERE j.id = $1`, [jobId]);
    const x = r.rows[0];
    if (!x?.consultantId) return;
    const send = push();
    if (!send) { console.error("bay station finish push: the push file (exports sendPushToUser) was not found in this folder"); return; }
    await send(x.consultantId, {
      title: "Work finished in the bay",
      body: `${x.regNo} (${x.jobNo}) is finished${x.bay ? ` in ${x.bay}` : ""}. ${x.teamDone ? `The team completed the Team Self-Inspection.${x.nextStage ? ` Next step: ${x.nextStage}.` : ""} Please continue the job.` : "Please check the job."}`,
      url: process.env.BAY_FINISH_PUSH_URL || (x.dept ? `/${String(x.dept).trim().toLowerCase().replace(/\s+/g, "-")}` : "/job-dashboard"),
      tag: `bay-finished-${jobId}`,
    });
  } catch (e) { console.error("work finished push:", e.message); }
};
router.post("/bay-station/jobs/:jobId/finish", authenticateToken, jobLock, async (req, res) => {
  const jobId = toInt(req.params.jobId);
  if (!Number.isInteger(jobId)) return res.status(400).json({ message: "Invalid job" });
  try {
    await ensure();
    const hide = (await hideProvided()) ? providedSql("p") : "";
    // every issued spare part must be marked used / not used (the stores need to know what to take back)
    const open = await pool.query(
      `SELECT count(*)::int AS n FROM job_spare_part p
        WHERE p.job_id = $1 AND COALESCE(p.issued_qty, 0) - COALESCE(p.returned_qty, 0) > 0
          AND NOT EXISTS (SELECT 1 FROM job_bay_part_use u WHERE u.job_id = p.job_id AND u.part_id = p.id) ${hide}`, [jobId]).then((x) => x.rows[0].n).catch(() => 0);   // 0 when the stock columns do not exist
    if (open > 0) return res.status(409).json({ message: `Mark the ${open} issued spare part${open === 1 ? "" : "s"} as Used / Not used first` });
    const r = await pool.query(
      `UPDATE job_bay_work SET finished_at = CURRENT_TIMESTAMP, finished_by = $2 WHERE job_id = $1 AND started_at IS NOT NULL AND finished_at IS NULL AND on_hold_at IS NULL RETURNING job_id`,
      [jobId, currentUserId(req)]);
    if (r.rowCount === 0) return res.status(409).json({ message: "This job is not working in a bay (put it on hold? Resume it first)" });
    notifyCustomerFinished(jobId);   // SMS to the customer (once; a failure never undoes the finish)
    notifyConsultantFinished(jobId); // PUSH to the consultant: the bay finished (Team Self-Inspection done on the Bay board), the job can move on
    return res.json({ message: "Work finished" });
  } catch (e) { console.error("bay station finish:", e); return res.status(500).json({ message: "Server error" }); }
});

// a repair line is marked done / not done (only while the job works in a bay)
const isWorking = async (jobId) => (await pool.query("SELECT 1 FROM job_bay_work WHERE job_id = $1 AND started_at IS NOT NULL AND finished_at IS NULL AND on_hold_at IS NULL", [jobId])).rowCount > 0;
router.post("/bay-station/jobs/:jobId/repairs/:itemId", authenticateToken, jobLock, async (req, res) => {
  const jobId = toInt(req.params.jobId), itemId = toInt(req.params.itemId);
  if (!Number.isInteger(jobId) || !Number.isInteger(itemId)) return res.status(400).json({ message: "Invalid request" });
  try {
    await ensure();
    if (!(await isWorking(jobId))) return res.status(409).json({ message: "This job is not working in a bay" });
    const own = await pool.query("SELECT 1 FROM job_repair_item WHERE id = $1 AND job_id = $2", [itemId, jobId]);
    if (own.rowCount === 0) return res.status(404).json({ message: "Repair item not found" });
    if (req.body?.done === false) await pool.query("DELETE FROM job_bay_repair_done WHERE job_id = $1 AND item_id = $2", [jobId, itemId]);
    else await pool.query("INSERT INTO job_bay_repair_done (job_id, item_id, done_by) VALUES ($1, $2, $3) ON CONFLICT (job_id, item_id) DO NOTHING", [jobId, itemId, currentUserId(req)]);
    return res.json({ message: "Saved" });
  } catch (e) { console.error("bay station repair:", e); return res.status(500).json({ message: "Server error" }); }
});

// an issued spare part was used / not used
router.post("/bay-station/jobs/:jobId/parts/:partId", authenticateToken, jobLock, async (req, res) => {
  const jobId = toInt(req.params.jobId), partId = toInt(req.params.partId);
  if (!Number.isInteger(jobId) || !Number.isInteger(partId)) return res.status(400).json({ message: "Invalid request" });
  try {
    await ensure();
    if (!(await isWorking(jobId))) return res.status(409).json({ message: "This job is not working in a bay" });
    const own = await pool.query("SELECT 1 FROM job_spare_part WHERE id = $1 AND job_id = $2", [partId, jobId]);
    if (own.rowCount === 0) return res.status(404).json({ message: "Spare part not found" });
    const used = req.body?.used;
    if (used === null || used === undefined) await pool.query("DELETE FROM job_bay_part_use WHERE job_id = $1 AND part_id = $2", [jobId, partId]);
    else await pool.query(
      `INSERT INTO job_bay_part_use (job_id, part_id, used, marked_by) VALUES ($1, $2, $3, $4)
       ON CONFLICT (job_id, part_id) DO UPDATE SET used = EXCLUDED.used, marked_at = CURRENT_TIMESTAMP, marked_by = EXCLUDED.marked_by`, [jobId, partId, used === true, currentUserId(req)]);
    return res.json({ message: "Saved" });
  } catch (e) { console.error("bay station part:", e); return res.status(500).json({ message: "Server error" }); }
});

// the push service (same lookup as invoice.routes.js): a ./push*.js file next to the routes that exports sendPushToUser
let pushFn;
const push = () => {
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
};

// remind the stores (Inventory users) by a push notification that the parts of this job are not issued yet
router.post("/bay-station/jobs/:jobId/remind-stores", authenticateToken, jobLock, async (req, res) => {
  const jobId = toInt(req.params.jobId);
  if (!Number.isInteger(jobId)) return res.status(400).json({ message: "Invalid job" });
  try {
    await ensure();
    const info = (await pool.query(
      `SELECT j.job_no, j.reg_no, (SELECT b.name FROM department_bay b WHERE b.id = $2) AS bay FROM job j WHERE j.id = $1`, [jobId, await bayOfJob(jobId)])).rows[0];
    if (!info) return res.status(404).json({ message: "Job not found" });
    const hide = (await hideProvided()) ? providedSql("job_spare_part") : "";
    const partsSql = (missing) => pool.query(`SELECT name, qty, ${missing} AS missing FROM job_spare_part WHERE job_id = $1 ${hide} ORDER BY id`, [jobId]).then((r) => r.rows);
    const parts = await partsSql(`GREATEST(qty - GREATEST(COALESCE(issued_qty, 0) - COALESCE(returned_qty, 0), 0), 0)::float`)
      .catch(() => partsSql("qty::float"));   // the stock columns do not exist yet
    const list = parts.filter((p) => Number(p.missing) > 0);
    if (list.length === 0) return res.status(409).json({ message: "All spare parts of this job are already issued" });
    const last = (await pool.query("SELECT sent_at FROM job_part_reminder WHERE job_id = $1 AND sent_at > now() - interval '10 minutes' ORDER BY sent_at DESC LIMIT 1", [jobId])).rows[0];
    if (last) return res.status(429).json({ message: "A reminder was sent a few minutes ago. Please wait 10 minutes." });
    const message = `Bay reminder: ${info.bay || "A bay"} is waiting for spare parts for ${info.reg_no} (${info.job_no}): ` +
      list.map((p) => `${p.name} x${Number(p.missing)}`).join(", ") + ". Please issue them.";
    const send = push();
    if (!send) { console.error("bay station remind: the push file (exports sendPushToUser) was not found in this folder"); return res.status(500).json({ message: "Push notifications are not set up on the server" }); }
    const envIds = String(process.env.STORES_PUSH_MENU_IDS || "").split(",").map((x) => x.trim()).filter((x) => /^\d+$/.test(x) && Number(x) > 0).map(Number);
    const menu = envIds.length
      ? await pool.query("SELECT id, route FROM admin_uimenudata WHERE id = ANY($1::int[])", [envIds])
      : await pool.query(`SELECT id, route FROM admin_uimenudata WHERE status <> 'permission' AND route IS NOT NULL AND route NOT IN ('#', '') AND (route ILIKE '/inventory%' OR route ILIKE '/spare-parts%') ORDER BY (route ILIKE '/inventory%') DESC, id`);
    if (menu.rowCount === 0) return res.status(409).json({ message: "No Inventory menu found (set STORES_PUSH_MENU_IDS in .env)" });
    const users = await pool.query(
      `SELECT DISTINCT u.id FROM admin_user u JOIN admin_role r ON r.id = u.role_id
        WHERE r.privileges::text[] && $1::text[] AND COALESCE(r.status, 'active') = 'active'`, [menu.rows.map((m) => String(m.id))]);
    if (users.rowCount === 0) return res.status(409).json({ message: "No user has the Inventory page, nobody to notify" });
    const url = process.env.STORES_PUSH_URL || menu.rows.find((m) => m.route)?.route || "/inventory";
    const body = `${info.bay || "A bay"} · ${info.reg_no} (${info.job_no}): ` + list.map((p) => `${p.name} x${Number(p.missing)}`).join(", ");
    let notified = 0;
    for (const u of users.rows) {
      try { await send(u.id, { title: "Spare parts not issued yet", body, url, tag: `bay-parts-${jobId}` }); notified += 1; }
      catch (e) { console.error("bay station remind push:", e.message); }
    }
    await pool.query("INSERT INTO job_part_reminder (job_id, bay_id, sent_by, sms_sent, notified, message) VALUES ($1, $2, $3, false, $4, $5)", [jobId, await bayOfJob(jobId), currentUserId(req), notified, body]);
    if (notified === 0) return res.status(502).json({ message: "The notification could not be sent" });
    return res.json({ message: `The stores (${notified} user${notified === 1 ? "" : "s"}) got the notification`, sent: true, notified });
  } catch (e) { console.error("bay station remind:", e); return res.status(500).json({ message: "Server error" }); }
});

// put the working job on hold (reason required): the bay is free, the job waits in the "On hold" list of this bay
router.post("/bay-station/jobs/:jobId/hold", authenticateToken, jobLock, async (req, res) => {
  const jobId = toInt(req.params.jobId);
  if (!Number.isInteger(jobId)) return res.status(400).json({ message: "Invalid job" });
  const reason = String(req.body?.reason ?? "").trim().slice(0, 300);
  if (!reason) return res.status(400).json({ message: "Select or type a reason for the hold" });
  try {
    await ensure();
    const r = await pool.query(
      `UPDATE job_bay_work SET on_hold_at = CURRENT_TIMESTAMP, hold_reason = $2, held_by = $3
        WHERE job_id = $1 AND started_at IS NOT NULL AND finished_at IS NULL AND on_hold_at IS NULL RETURNING job_id`,
      [jobId, reason, currentUserId(req)]);
    if (r.rowCount === 0) return res.status(409).json({ message: "This job is not working in a bay" });
    return res.json({ message: "Job put on hold" });
  } catch (e) { console.error("bay station hold:", e); return res.status(500).json({ message: "Server error" }); }
});

// resume an on-hold job: only one job works in a bay at a time
router.post("/bay-station/jobs/:jobId/resume", authenticateToken, jobLock, async (req, res) => {
  const jobId = toInt(req.params.jobId);
  if (!Number.isInteger(jobId)) return res.status(400).json({ message: "Invalid job" });
  const client = await pool.connect();
  try {
    await ensure();
    const bayId = await bayOfJob(jobId);
    if (!bayId) return res.status(409).json({ message: "This job is not allocated to a bay" });
    await client.query("BEGIN");
    await client.query("SELECT pg_advisory_xact_lock($1)", [bayId]);
    const busy = await client.query(
      `SELECT j.job_no FROM job_bay_work w JOIN job j ON j.id = w.job_id
        WHERE w.bay_id = $1 AND w.started_at IS NOT NULL AND w.finished_at IS NULL AND w.on_hold_at IS NULL AND w.job_id <> $2 LIMIT 1`, [bayId, jobId]);
    if (busy.rowCount > 0) { await client.query("ROLLBACK"); return res.status(409).json({ message: `${busy.rows[0].job_no} is working in this bay. Put it on hold or finish it first.` }); }
    const r = await client.query(
      `UPDATE job_bay_work SET held_seconds = COALESCE(held_seconds, 0) + GREATEST(extract(epoch FROM (CURRENT_TIMESTAMP - on_hold_at))::int, 0),
              on_hold_at = NULL, hold_reason = NULL, held_by = NULL
        WHERE job_id = $1 AND started_at IS NOT NULL AND finished_at IS NULL AND on_hold_at IS NOT NULL RETURNING job_id`, [jobId]);
    if (r.rowCount === 0) { await client.query("ROLLBACK"); return res.status(409).json({ message: "This job is not on hold" }); }
    await client.query("COMMIT");
    return res.json({ message: "Work resumed" });
  } catch (e) {
    try { await client.query("ROLLBACK"); } catch (_) { /* ignore */ }
    console.error("bay station resume:", e); return res.status(500).json({ message: "Server error" });
  } finally { client.release(); }
});

module.exports = router;