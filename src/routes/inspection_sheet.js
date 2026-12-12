const express = require("express");
const authenticateToken = require("../middleware/authMiddleware");
const pool = require("../config/db");

// Inspection sheet of a job (Vehicle Job Inspection > "Create inspection sheet"): Section A fluid inspection, fluid details,
// Section B other key inspections, notes and the confirmation. Stored as one JSON document per job.
// Mount (same prefix as the other stage routes):   app.use("/evidence", require("./routes/inspection_sheet.routes"));
const router = express.Router();

const A_COUNT = 5;
const B_COUNT = 20;
const A_VALUES = ["OK", "TOP_UP", "CHANGED"];
const B_VALUES = ["OK", "ATTENTION", "DEFECTIVE", "NA"];
const FLUID_KEYS = ["engineOil", "coolant", "transmission", "differential", "hydrometer", "additional"];

const toInt = (v) => { const n = Number(String(v ?? "").trim()); return Number.isInteger(n) ? n : NaN; };
const text = (v, max) => (typeof v === "string" ? v.trim().slice(0, max) : "");
const uid = (req) => { const n = Number(req.user?.user_id ?? req.user?.id); return Number.isInteger(n) ? n : null; };

let ready = null;
const ensure = () => (ready ||= pool.query(`
  CREATE TABLE IF NOT EXISTS job_inspection_sheet (
    job_id     integer PRIMARY KEY REFERENCES job (id) ON DELETE CASCADE,
    data       jsonb NOT NULL DEFAULT '{}'::jsonb,
    saved_by   integer,
    updated_at timestamptz NOT NULL DEFAULT CURRENT_TIMESTAMP
  )`).catch((e) => { ready = null; throw e; }));

// keep only what the sheet knows (item numbers, allowed answers, trimmed text)
function sanitize(b) {
  const rows = (src, count, allowed) => {
    const out = {};
    for (let n = 1; n <= count; n += 1) {
      const x = src?.[n];
      const r = allowed.includes(x?.r) ? x.r : "";
      const note = text(x?.n, 300);
      if (r || note) out[n] = { r, n: note };
    }
    return out;
  };
  const fluid = {};
  FLUID_KEYS.forEach((k) => { const v = text(b?.fluid?.[k], 200); if (v) fluid[k] = v; });
  return {
    a: rows(b?.a, A_COUNT, A_VALUES),
    fluid,
    b: rows(b?.b, B_COUNT, B_VALUES),
    notes: text(b?.notes, 3000),
    headMechanic: text(b?.headMechanic, 120),
    supervisor: text(b?.supervisor, 120),
    date: /^\d{4}-\d{2}-\d{2}$/.test(b?.date || "") ? b.date : "",
  };
}

// A job made by "Transfer to other departments" uses the inspection sheet of the MAIN job (A -> B -> C: the sheet of A), in every department.
async function rootOf(jobId) {
  try {
    const r = await pool.query(
      `WITH RECURSIVE up AS (
         SELECT id, source_job_id, 0 AS depth FROM job WHERE id = $1
         UNION ALL
         SELECT j.id, j.source_job_id, up.depth + 1 FROM job j JOIN up ON j.id = up.source_job_id WHERE up.depth < 10
       ) SELECT id FROM up WHERE source_job_id IS NULL ORDER BY depth LIMIT 1`, [jobId]);
    return r.rows[0]?.id || jobId;
  } catch (_) { return jobId; }   // source_job_id does not exist yet: every job has its own sheet
}

async function loadJob(jobId) {
  const r = await pool.query(
    `SELECT j.id, j.job_no AS "jobNo", j.reg_no AS "regNo", c.customer_name AS "customerName", d.name AS "departmentName"
       FROM job j JOIN customer c ON c.id = j.customer_id LEFT JOIN department d ON d.id = j.department_id WHERE j.id = $1`, [jobId]);
  return r.rows[0] || null;
}

// GET /inspection-sheet-jobs  -> ids of the jobs that have an inspection sheet (the job lists show an "Inspection Sheet" button for them)
router.get("/inspection-sheet-jobs", authenticateToken, async (req, res) => {
  try {
    await ensure();
    const r = await pool.query("SELECT job_id FROM job_inspection_sheet");
    return res.json(r.rows.map((x) => x.job_id));
  } catch (e) { console.error("inspection sheet jobs:", e.code, e.message); return res.status(500).json({ message: "Server error" }); }
});

// GET /jobs/:id/inspection-sheet
router.get("/jobs/:id/inspection-sheet", authenticateToken, async (req, res) => {
  const asked = toInt(req.params.id);
  if (!Number.isInteger(asked)) return res.status(400).json({ message: "Invalid job" });
  try {
    await ensure();
    const jobId = await rootOf(asked);   // the sheet of the main job
    const job = await loadJob(jobId);
    if (!job) return res.status(404).json({ message: "Job not found" });
    const r = await pool.query(
      `SELECT s.data, s.updated_at AS "updatedAt", trim(concat(u.first_name, ' ', u.last_name)) AS "savedByName"
         FROM job_inspection_sheet s LEFT JOIN admin_user u ON u.id = s.saved_by WHERE s.job_id = $1`, [jobId]);
    const row = r.rows[0];
    return res.json({ job, data: row?.data || {}, updatedAt: row?.updatedAt || null, savedByName: row?.savedByName || "" });
  } catch (e) { console.error("load inspection sheet:", e.code, e.message); return res.status(500).json({ message: "Server error" }); }
});

// PUT /jobs/:id/inspection-sheet   body = the sheet
router.put("/jobs/:id/inspection-sheet", authenticateToken, async (req, res) => {
  const asked = toInt(req.params.id);
  if (!Number.isInteger(asked)) return res.status(400).json({ message: "Invalid job" });
  try {
    await ensure();
    const jobId = await rootOf(asked);   // the sheet of the main job
    const job = await loadJob(jobId);
    if (!job) return res.status(404).json({ message: "Job not found" });
    const data = sanitize(req.body);
    await pool.query(
      `INSERT INTO job_inspection_sheet (job_id, data, saved_by) VALUES ($1, $2::jsonb, $3)
       ON CONFLICT (job_id) DO UPDATE SET data = EXCLUDED.data, saved_by = EXCLUDED.saved_by, updated_at = CURRENT_TIMESTAMP`,
      [jobId, JSON.stringify(data), uid(req)]);
    return res.json({ ok: true });
  } catch (e) { console.error("save inspection sheet:", e.code, e.message); return res.status(500).json({ message: "Server error" }); }
});

module.exports = router;