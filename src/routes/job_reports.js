const express = require("express");
const { randomBytes } = require("node:crypto");
const authenticateToken = require("../middleware/authMiddleware");
const pool = require("../config/db");

// Report column of the job lists: which reports exist for each job of the page.
//   inspection sheet · estimate before / after the customer confirmation (the ones sent by SMS) · spare parts report of the parts the customer provides ·
//   invoice · scanner report files.
// Mount:   app.use("/job_reports", require("./routes/job_reports.routes"));
const router = express.Router();

let ready = null;
const ensure = () => (ready ||= pool.query(`
  CREATE TABLE IF NOT EXISTS job_inspection_sheet (
    job_id     integer PRIMARY KEY REFERENCES job (id) ON DELETE CASCADE,
    data       jsonb NOT NULL DEFAULT '{}'::jsonb,
    saved_by   integer,
    updated_at timestamptz NOT NULL DEFAULT CURRENT_TIMESTAMP
  );
  ALTER TABLE job_customer_approval ADD COLUMN IF NOT EXISTS estimate_token text, ADD COLUMN IF NOT EXISTS estimate_token_full text, ADD COLUMN IF NOT EXISTS estimate_token_approved text,
    ADD COLUMN IF NOT EXISTS client_parts_token text, ADD COLUMN IF NOT EXISTS client_parts jsonb NOT NULL DEFAULT '[]'::jsonb;
`).catch((e) => { ready = null; throw e; }));

// reports of the given jobs: { [jobId]: {jobNo, department, sheet, estimateBefore, estimateApproved, clientPartsToken, invoice, scanner} }
async function reportsOf(ids) {
  const r = await pool.query(
    `SELECT j.id, j.job_no AS "jobNo", d.name AS department,
            (EXISTS (SELECT 1 FROM job_inspection_sheet s WHERE s.job_id = j.id) OR d.name ILIKE 'mechanic%') AS sheet,   -- a Mechanical job always has its inspection sheet (blank until it is filled in and saved)
            a.estimate_token AS "tokAny", a.estimate_token_full AS "tokFull", a.estimate_token_approved AS "tokApproved", a.decision,
            (a.parts_by = 'CLIENT' AND jsonb_array_length(COALESCE(a.client_parts, '[]'::jsonb)) > 0) AS "clientParts", a.client_parts_token AS "partsToken",
            (SELECT json_build_object('no', i.invoice_no, 'status', i.status) FROM invoice i WHERE i.job_id = j.id LIMIT 1) AS invoice,
            COALESCE((SELECT json_agg(json_build_object('id', f.id, 'name', f.file_name, 'url', f.file_url) ORDER BY f.id) FROM job_inspection_file f WHERE f.job_id = j.id), '[]'::json) AS scanner
       FROM job j LEFT JOIN job_customer_approval a ON a.job_id = j.id LEFT JOIN department d ON d.id = j.department_id
      WHERE j.id = ANY($1::int[])`, [ids]);
  const out = {};
  for (const x of r.rows) {
    // the report page of the parts the customer provides needs a token: make it now when the link was never sent
    let partsToken = x.partsToken;
    if (x.clientParts && !partsToken) {
      partsToken = randomBytes(24).toString("hex");
      await pool.query("UPDATE job_customer_approval SET client_parts_token = $1 WHERE job_id = $2 AND client_parts_token IS NULL", [partsToken, x.id]).catch(() => {});
    }
    // estimates sent before this feature exist only as the "latest" one: it is the approved one when the customer decision is recorded, else the full one
    const before = x.tokFull || (!x.tokApproved && x.tokAny && !x.decision ? x.tokAny : null);
    const approved = x.tokApproved || (!x.tokFull && x.tokAny && x.decision ? x.tokAny : null);
    out[x.id] = {
      jobId: x.id, jobNo: x.jobNo, department: x.department,
      sheet: x.sheet,
      estimateBefore: before,
      estimateApproved: approved,
      clientPartsToken: x.clientParts ? partsToken : null,
      invoice: x.invoice || null,
      scanner: (x.scanner || []).filter((f) => f.url),
    };
  }
  return out;
}
const hasAny = (e) => Boolean(e && (e.sheet || e.estimateBefore || e.estimateApproved || e.clientPartsToken || e.invoice || (e.scanner || []).length));

// GET /job-reports?ids=1,2,3
// A job made by "Transfer to other departments" (job.source_job_id) also lists the reports of the job(s) it was transferred from, as `linked`.
router.get("/job-reports", authenticateToken, async (req, res) => {
  const ids = String(req.query.ids || "").split(",").map((x) => Number(x)).filter((n) => Number.isInteger(n) && n > 0).slice(0, 200);
  if (ids.length === 0) return res.json({});
  try {
    await ensure();
    // source jobs of every requested job (nearest first, max 5 levels)
    const chain = await pool.query(
      `WITH RECURSIVE c AS (
         SELECT id AS root, source_job_id AS src, 1 AS depth FROM job WHERE id = ANY($1::int[]) AND source_job_id IS NOT NULL
         UNION ALL
         SELECT c.root, j.source_job_id, c.depth + 1 FROM c JOIN job j ON j.id = c.src WHERE j.source_job_id IS NOT NULL AND c.depth < 5
       ) SELECT root, src, depth FROM c ORDER BY root, depth`, [ids]);
    const all = [...new Set([...ids, ...chain.rows.map((c) => c.src)])];
    const map = await reportsOf(all);
    const out = {};
    for (const id of ids) {
      const own = map[id];
      if (!own) continue;
      const linked = chain.rows.filter((c) => c.root === id).map((c) => map[c.src]).filter(hasAny);
      out[id] = { ...own, linked };
    }
    return res.json(out);
  } catch (e) { console.error("job reports:", e.code, e.message); return res.status(500).json({ message: "Server error" }); }
});

module.exports = router;