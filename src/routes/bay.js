const express = require("express");
const authenticateToken = require("../middleware/authMiddleware");
const pool = require("../config/db");

const dayjs = require('dayjs');
const utc = require('dayjs/plugin/utc');
const timezone = require('dayjs/plugin/timezone');

dayjs.extend(utc);
dayjs.extend(timezone);


const router = express.Router();

const BAY_STAGE_NO = 6;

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
const BAY_COLS = `id, department_id AS "departmentId", name, sort_order AS "sortOrder", is_active AS "isActive"`;

// GET /bay-department/:name -> { id, name, hasBayAllocation }   (the dashboard knows the department NAME only)
router.get("/bay-department/:name", authenticateToken, async (req, res) => {
  const name = clean(req.params.name);
  if (!name) return res.status(400).json({ message: "Invalid department" });
  try {
    const r = await pool.query(
      `SELECT id, name, COALESCE(has_bay_allocation, false) AS "hasBayAllocation" FROM department WHERE lower(name) = lower($1) AND is_active`,
      [name]
    );
    if (r.rowCount === 0) return res.status(404).json({ message: "Department not found" });
    return res.json(r.rows[0]);
  } catch (error) {
    console.error("Error loading bay department:", error);
    return res.status(500).json({ message: "Server error" });
  }
});

// Load of each bay: the jobs waiting / washing in it + their total estimated time.
// The estimate of a wash job = the times chosen in the Customer Concern recording ("Time to wash 1 Hrs", "Drying and vacuum 30 Min" ...), read from the option names.
const optionMinutes = (name) => {
  const m = String(name || "").match(/(\d+(?:\.\d+)?)\s*(hours?|hrs?|h|minutes?|mins?|m)\b/i);
  if (!m) return 0;
  return /^h/i.test(m[2]) ? Number(m[1]) * 60 : Number(m[1]);
};
// Wash estimate: the Customer Concern recording saves "Estimated Time to Wash" and "Estimated Time to Drying and Vacuum" as decimal hours on job_complaint.
// The column names are found at run time (any column with "wash" / "dry" in its name, e.g. est_wash_hours / est_dry_hours), so no name is guessed here.
const washDry = (row) => {
  const h = (re) => { const k = Object.keys(row || {}).find((x) => re.test(x) && !/(^id$|job_id|_by$|_at$|option)/i.test(x)); return k ? Number(row[k]) || 0 : 0; };
  return { washMin: Math.round(h(/wash/i) * 60), dryMin: Math.round(h(/dry|vacuum/i) * 60) };
};
async function bayLoad(departmentId, excludeJobId) {
  try {
    const t = await pool.query("SELECT to_regclass('job_bay_work') AS bw, to_regclass('job_complaint') AS jc, to_regclass('job_complaint_option') AS jo");
    const { bw, jc, jo } = t.rows[0];
    const r = await pool.query(
      `SELECT a.bay_id AS "bayId", j.id AS "jobId", ${jc ? `(SELECT to_jsonb(c) FROM job_complaint c WHERE c.job_id = j.id)` : "NULL::jsonb"} AS cj,
              ${jc && jo ? `COALESCE((SELECT json_agg(o.option_name) FROM job_complaint c JOIN job_complaint_option o ON o.job_complaint_id = c.id
                                WHERE c.job_id = j.id AND (o.list_title ~* '(time|dry)' OR o.option_name ~* '^\\s*\\d+(\\.\\d+)?\\s*(hrs?|hours?|mins?|minutes?)')), '[]'::json)` : "'[]'::json"} AS names
         FROM job_bay_allocation a
         JOIN job j ON j.id = a.job_id
         ${bw ? "LEFT JOIN job_bay_work w ON w.job_id = j.id" : ""}
        WHERE a.bay_id IN (SELECT id FROM department_bay WHERE department_id = $1)
          AND j.status = 'IN_PROGRESS' AND j.id <> $2 ${bw ? "AND w.finished_at IS NULL" : ""}`, [departmentId, excludeJobId]);
    const out = new Map();
    for (const x of r.rows) {
      const w = washDry(x.cj);
      let mins = w.washMin + w.dryMin;
      if (!mins) mins = (x.names || []).reduce((s, n) => s + optionMinutes(n), 0);   // old data: times typed as options
      const o = out.get(Number(x.bayId)) || { jobs: 0, minutes: 0, noEstimate: 0 };
      o.jobs += 1; o.minutes += mins; if (!mins) o.noEstimate += 1;
      out.set(Number(x.bayId), o);
    }
    return out;
  } catch (e) { console.error("wash bay load:", e.message); return new Map(); }   // never breaks the allocation screen
}

// GET /jobs/:id/bay-allocation -> job, the department's bays (inactive ones included, shown as "Inactive"), saved allocation
router.get("/jobs/:id/bay-allocation", authenticateToken, async (req, res) => {
  const jobId = toInt(req.params.id);
  if (!Number.isInteger(jobId)) return res.status(400).json({ message: "Invalid job" });
  try {
    const jobRes = await pool.query(
      `SELECT j.id, j.job_no AS "jobNo", j.reg_no AS "regNo", j.status, j.current_stage_no AS "stageNo",
              j.department_id AS "departmentId", d.name AS "departmentName", COALESCE(d.has_bay_allocation, false) AS "hasBayAllocation"
       FROM job j LEFT JOIN department d ON d.id = j.department_id WHERE j.id = $1`,
      [jobId]
    );
    if (jobRes.rowCount === 0) return res.status(404).json({ message: "Job not found" });
    const job = jobRes.rows[0];
    if (!job.departmentId) return res.status(409).json({ message: "This job has no department yet" });
    if (!job.hasBayAllocation) return res.status(409).json({ message: `Bay allocation is not used in the ${job.departmentName} department` });

    const [bays, saved, load] = await Promise.all([
      pool.query(`SELECT ${BAY_COLS} FROM department_bay WHERE department_id = $1 ORDER BY sort_order, id`, [job.departmentId]),
      pool.query(`SELECT bay_id AS "bayId", bay_name AS "bayName", updated_at AS "updatedAt" FROM job_bay_allocation WHERE job_id = $1`, [jobId]),
      bayLoad(job.departmentId, jobId),
    ]);
    return res.json({
      job,
      bayStageNo: BAY_STAGE_NO,
      canAllocate: job.status === "IN_PROGRESS" && job.stageNo >= BAY_STAGE_NO,
      bays: bays.rows.map((b) => { const l = load.get(Number(b.id)); return { ...b, jobCount: l?.jobs || 0, estMinutes: Math.round(l?.minutes || 0), noEstimate: l?.noEstimate || 0 }; }),
      allocation: saved.rows[0] || null,
    });
  } catch (error) {
    console.error("Error loading bay allocation:", error);
    return res.status(500).json({ message: "Server error" });
  }
});

// PUT /jobs/:id/bay-allocation   { bayId }
// Saves the bay. At stage 6 the stage is completed and the job moves to stage 7.
router.put("/jobs/:id/bay-allocation", authenticateToken, async (req, res) => {
  const jobId = toInt(req.params.id);
  const bayId = toInt(req.body?.bayId);
  if (!Number.isInteger(jobId)) return res.status(400).json({ message: "Invalid job" });
  if (!Number.isInteger(bayId)) return res.status(400).json({ message: "Select the bay" });

  const userId = currentUserId(req);
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const jobRes = await client.query(
      `SELECT j.id, j.status, j.current_stage_no, j.department_id, COALESCE(d.has_bay_allocation, false) AS has_bay
       FROM job j LEFT JOIN department d ON d.id = j.department_id WHERE j.id = $1 FOR UPDATE OF j`,
      [jobId]
    );
    if (jobRes.rowCount === 0) {
      await client.query("ROLLBACK");
      return res.status(404).json({ message: "Job not found" });
    }
    const job = jobRes.rows[0];
    if (!job.has_bay) {
      await client.query("ROLLBACK");
      return res.status(409).json({ message: "Bay allocation is not used in this department" });
    }
    if (job.status !== "IN_PROGRESS" || !job.department_id || job.current_stage_no < BAY_STAGE_NO) {
      await client.query("ROLLBACK");
      return res.status(409).json({ message: "This job is not ready for bay allocation" });
    }

    const prev = await client.query("SELECT bay_id FROM job_bay_allocation WHERE job_id = $1", [jobId]);
    const prevBay = prev.rows[0]?.bay_id ?? null;
    const bay = await client.query("SELECT id, name, is_active FROM department_bay WHERE id = $1 AND department_id = $2", [bayId, job.department_id]);
    if (bay.rowCount === 0) {
      await client.query("ROLLBACK");
      return res.status(400).json({ message: "Invalid bay" });
    }
    if (!bay.rows[0].is_active && bayId !== prevBay) {
      await client.query("ROLLBACK");
      return res.status(400).json({ message: `${bay.rows[0].name} is inactive and cannot be selected` });
    }

    await client.query(
      `INSERT INTO job_bay_allocation (job_id, bay_id, bay_name, allocated_by) VALUES ($1, $2, $3, $4)
       ON CONFLICT (job_id) DO UPDATE SET bay_id = EXCLUDED.bay_id, bay_name = EXCLUDED.bay_name, allocated_by = EXCLUDED.allocated_by, updated_at = CURRENT_TIMESTAMP`,
      [jobId, bayId, bay.rows[0].name, userId]
    );

    let currentStageNo = job.current_stage_no;
    if (job.current_stage_no === BAY_STAGE_NO) {
      const next = BAY_STAGE_NO + 1;
      await client.query(`UPDATE job_stage SET status = 'COMPLETED', completed_at = CURRENT_TIMESTAMP, completed_by = $3 WHERE job_id = $1 AND stage_no = $2`, [jobId, BAY_STAGE_NO, userId]);
      await client.query(`UPDATE job_stage SET status = 'IN_PROGRESS', started_at = CURRENT_TIMESTAMP WHERE job_id = $1 AND stage_no = $2`, [jobId, next]);
      await client.query("UPDATE job SET current_stage_no = $1, updated_at = CURRENT_TIMESTAMP WHERE id = $2", [next, jobId]);
      currentStageNo = next;
    } else {
      await client.query("UPDATE job SET updated_at = CURRENT_TIMESTAMP WHERE id = $1", [jobId]);
    }
    await client.query("COMMIT");
    return res.json({ message: "Bay allocated", currentStageNo });
  } catch (error) {
    try { await client.query("ROLLBACK"); } catch (_) { /* ignore */ }
    console.error("Error saving bay allocation:", error.code, error.message);
    return res.status(500).json({ message: "Server error" });
  } finally {
    client.release();
  }
});

module.exports = router;
