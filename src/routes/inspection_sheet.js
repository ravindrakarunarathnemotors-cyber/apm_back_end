const express = require("express");
const authenticateToken = require("../middleware/authMiddleware");
const pool = require("../config/db");
const { randomBytes } = require("crypto");
const { sendSms, toSriLankaNumber } = require("../services/sms.service");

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
  );
  ALTER TABLE job_inspection_sheet ADD COLUMN IF NOT EXISTS share_token text, ADD COLUMN IF NOT EXISTS share_html text, ADD COLUMN IF NOT EXISTS shared_at timestamptz, ADD COLUMN IF NOT EXISTS shared_to text;
  `).catch((e) => { ready = null; throw e; }));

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
      `SELECT s.data, s.updated_at AS "updatedAt", s.shared_at AS "sharedAt", s.shared_to AS "sharedTo", trim(concat(u.first_name, ' ', u.last_name)) AS "savedByName"
         FROM job_inspection_sheet s LEFT JOIN admin_user u ON u.id = s.saved_by WHERE s.job_id = $1`, [jobId]);
    const row = r.rows[0];
    return res.json({ job, data: row?.data || {}, updatedAt: row?.updatedAt || null, savedByName: row?.savedByName || "", sharedAt: row?.sharedAt || null, sharedTo: row?.sharedTo || "" });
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

// ---- send the sheet to the customer: the sheet (made by the browser, same as the print) is kept behind a long random link and the link goes by SMS ----
const cleanDoc = (h) => String(h || "").slice(0, 600000)
  .replace(/<script[\s\S]*?<\/script\s*>/gi, "").replace(/<(iframe|object|embed|link|meta)\b[^>]*>/gi, "")
  .replace(/\son\w+\s*=\s*("[^"]*"|'[^']*'|[^\s>]+)/gi, "").replace(/javascript:/gi, "");

// POST /jobs/:id/inspection-sheet/send   { html, phone? }   (the sheet must be saved first)
router.post("/jobs/:id/inspection-sheet/send", authenticateToken, async (req, res) => {
  const asked = toInt(req.params.id);
  if (!Number.isInteger(asked)) return res.status(400).json({ message: "Invalid job" });
  try {
    await ensure();
    const jobId = await rootOf(asked);
    const job = await loadJob(jobId);
    if (!job) return res.status(404).json({ message: "Job not found" });
    const phoneOverride = text(req.body?.phone, 30);
    if (phoneOverride && !toSriLankaNumber(phoneOverride)) return res.status(400).json({ message: "Enter a valid mobile number (07XXXXXXXX)" });
    const doc = typeof req.body?.html === "string" && req.body.html.length > 200 ? cleanDoc(req.body.html) : "";
    if (!doc) return res.status(400).json({ message: "The sheet is empty" });
    const cur = (await pool.query("SELECT share_token FROM job_inspection_sheet WHERE job_id = $1", [jobId])).rows[0];
    if (!cur) return res.status(409).json({ message: "Save the inspection sheet first" });
    const appBase = String(process.env.PUBLIC_APP_URL || req.headers.origin || "").replace(/\/+$/, "");
    if (!appBase) return res.status(500).json({ message: "The website address is not set (PUBLIC_APP_URL), the link cannot be made" });
    const token = cur.share_token || randomBytes(24).toString("hex");
    const prefix = /^\/[A-Za-z0-9_\-/]*$/.test(req.baseUrl || "") ? req.baseUrl : "";
    const link = `${appBase}/estimate/${token}?t=sheet${prefix ? `&p=${prefix}` : ""}`;
    const c = (await pool.query(
      `SELECT COALESCE(NULLIF(c.alt_contact_number, ''), c.contact_number) AS phone, c.contact_number AS main_phone
         FROM job j JOIN customer c ON c.id = j.customer_id WHERE j.id = $1`, [jobId])).rows[0] || {};
    const msg = `Vehicle inspection sheet for ${job.regNo} (${job.jobNo}): ${link}`;
    const trySms = async (to) => { try { return await sendSms(to, msg, { kind: "inspectionSheet" }); } catch (e) { console.error("inspection sheet sms:", e.message); return { sent: false, error: "Could not send the SMS" }; } };
    let sentTo = phoneOverride || c.phone;
    let sms = await trySms(sentTo);
    if (!sms?.sent && !phoneOverride && c.main_phone && c.main_phone !== c.phone) { sentTo = c.main_phone; sms = await trySms(sentTo); }
    if (sms?.sent) {
      await pool.query("UPDATE job_inspection_sheet SET share_token = $2, share_html = $3, shared_at = CURRENT_TIMESTAMP, shared_to = $4 WHERE job_id = $1", [jobId, token, doc, sentTo]);
    }
    return res.json({ sms, to: sentTo });
  } catch (e) { console.error("send inspection sheet:", e.code, e.message); return res.status(500).json({ message: "Server error" }); }
});

// GET /public/estimate-data/:token   (no login: the customer opens the link of the SMS; the app page /estimate/<token>?t=sheet shows it)
router.get("/public/estimate-data/:token", async (req, res) => {
  try {
    await ensure();
    const token = String(req.params.token || "");
    if (!/^[a-f0-9]{16,64}$/.test(token)) return res.status(404).json({ message: "This inspection sheet could not be found." });
    const r = await pool.query("SELECT s.share_html AS html, j.job_no AS \"jobNo\" FROM job_inspection_sheet s JOIN job j ON j.id = s.job_id WHERE s.share_token = $1", [token]);
    if (!r.rows[0]?.html) return res.status(404).json({ message: "This inspection sheet could not be found." });
    res.set("X-Robots-Tag", "noindex");
    res.set("Cache-Control", "private, no-store");
    return res.json({ jobNo: r.rows[0].jobNo, html: r.rows[0].html });
  } catch (e) { console.error("public inspection sheet:", e.code, e.message); return res.status(500).json({ message: "Server error" }); }
});

module.exports = router;