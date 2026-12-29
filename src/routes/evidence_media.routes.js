const express = require("express");
const authenticateToken = require("../middleware/authMiddleware");
const pool = require("../config/db");

// Photos / Videos of a job, added at ANY time after the Vehicle Evidence stage (stage 4) is completed: the "Photos / Videos" button of the job card.
// Mount (same prefix as the other evidence routes):   app.use("/evidence", require("./routes/evidence_media.routes"));
// The files are the same rows as the Vehicle Evidence photos (job_evidence_file, no checklist item), so the customer's evidence report shows them too.
// Works for a job in any status (in progress, completed, cancelled). No SMS is sent.
const router = express.Router();
const MAX_FILES_PER_JOB = 80;
const FILE_COLS = `id, item_id AS "itemId", file_name AS "fileName", file_url AS "fileUrl", file_type AS "fileType", category`;
// files added with the Photos / Videos button are marked (added_later), so the customer's report can show them in their own section
pool.query("ALTER TABLE public.job_evidence_file ADD COLUMN IF NOT EXISTS added_later boolean NOT NULL DEFAULT false").catch((e) => console.error("added_later column:", e.code, e.message));
const currentUserId = (req) => { const n = Number(req.user?.user_id ?? req.user?.id); return Number.isInteger(n) ? n : null; };
const clean = (v) => { if (v === undefined || v === null) return null; const s = String(v).trim(); return s === "" ? null : s; };
const toInt = (v) => { const s = clean(v); if (s === null) return null; const n = Number(s); return Number.isInteger(n) ? n : NaN; };

// GET /evidence/jobs/:id/extra-media -> { job, files: [{..., removable}], canAdd }
router.get("/jobs/:id/extra-media", authenticateToken, async (req, res) => {
  const jobId = toInt(req.params.id);
  if (!Number.isInteger(jobId)) return res.status(400).json({ message: "Invalid job" });
  try {
    const j = await pool.query(`SELECT id, job_no AS "jobNo", reg_no AS "regNo", status, current_stage_no AS "stageNo" FROM job WHERE id = $1`, [jobId]);
    if (j.rowCount === 0) return res.status(404).json({ message: "Job not found" });
    const files = await pool.query(
      `SELECT ${FILE_COLS}, (added_later AND uploaded_by IS NOT DISTINCT FROM $2 AND created_at > CURRENT_TIMESTAMP - interval '24 hours') AS removable
         FROM job_evidence_file WHERE job_id = $1 ORDER BY id`, [jobId, currentUserId(req)]);
    return res.json({ job: j.rows[0], files: files.rows, canAdd: Number(j.rows[0].stageNo) >= 5 });   // the Vehicle Evidence stage (stage 4) is completed
  } catch (e) {
    console.error("extra-media load:", e.code, e.message);
    return res.status(500).json({ message: "Server error" });
  }
});

// POST /evidence/jobs/:id/extra-media/files  { fileName, fileUrl, mimeType, size? }   (the browser uploads the file to the storage first)
router.post("/jobs/:id/extra-media/files", authenticateToken, async (req, res) => {
  const jobId = toInt(req.params.id);
  if (!Number.isInteger(jobId)) return res.status(400).json({ message: "Invalid job" });
  const b = req.body || {};
  const fileName = clean(b.fileName), fileUrl = clean(b.fileUrl), mime = clean(b.mimeType) || "";
  const size = b.size === undefined || b.size === null ? null : Number(b.size);
  if (!fileName || fileName.length > 200) return res.status(400).json({ message: "Invalid file name" });
  if (!fileUrl || fileUrl.length > 1000 || !/^https?:\/\//i.test(fileUrl)) return res.status(400).json({ message: "Invalid file URL" });
  const fileType = mime.startsWith("image/") ? "IMAGE" : mime.startsWith("video/") ? "VIDEO" : null;
  if (!fileType) return res.status(400).json({ message: "Only images and videos can be added" });
  if (size !== null && (!Number.isFinite(size) || size < 0)) return res.status(400).json({ message: "Invalid file size" });
  try {
    const j = await pool.query("SELECT current_stage_no AS \"stageNo\" FROM job WHERE id = $1", [jobId]);
    if (j.rowCount === 0) return res.status(404).json({ message: "Job not found" });
    if (Number(j.rows[0].stageNo) < 5) return res.status(409).json({ message: "Use the Vehicle Evidence window until that stage is completed" });
    const cnt = await pool.query("SELECT COUNT(*)::int AS n FROM job_evidence_file WHERE job_id = $1", [jobId]);
    if (cnt.rows[0].n >= MAX_FILES_PER_JOB) return res.status(409).json({ message: `A job can have at most ${MAX_FILES_PER_JOB} photos / videos` });
    const r = await pool.query(
      `INSERT INTO job_evidence_file (job_id, item_id, file_name, file_url, file_type, mime_type, file_size, uploaded_by, category, added_later)
       VALUES ($1, NULL, $2, $3, $4, $5, $6, $7, 'GENERAL', true) RETURNING ${FILE_COLS}`,
      [jobId, fileName, fileUrl, fileType, mime || null, size, currentUserId(req)]);
    return res.status(201).json({ message: "File added", file: r.rows[0] });
  } catch (e) {
    console.error("extra-media add:", e.code, e.message);
    return res.status(500).json({ message: "Server error" });
  }
});

// DELETE /evidence/extra-media/files/:id   only a file that YOU added with this Photos / Videos button in the last 24 hours (the photos taken in the Vehicle Evidence stage can never be removed here)
router.delete("/extra-media/files/:id", authenticateToken, async (req, res) => {
  const id = toInt(req.params.id);
  if (!Number.isInteger(id)) return res.status(400).json({ message: "Invalid file" });
  try {
    const r = await pool.query("DELETE FROM job_evidence_file WHERE id = $1 AND added_later AND uploaded_by IS NOT DISTINCT FROM $2 AND created_at > CURRENT_TIMESTAMP - interval '24 hours'", [id, currentUserId(req)]);
    if (r.rowCount === 0) return res.status(404).json({ message: "You can remove only the files you added in the last 24 hours" });
    return res.json({ message: "File removed" });
  } catch (e) {
    console.error("extra-media remove:", e.code, e.message);
    return res.status(500).json({ message: "Server error" });
  }
});

// GET /evidence/public/extra-media/:token   (no login: the customer's report page)  -> { files: [{ id, fileName, fileUrl, fileType, addedAt }] }
// The photos / videos added later with the Photos / Videos button, newest last. The report page shows them in their own section.
router.get("/public/extra-media/:token", async (req, res) => {
  const token = clean(req.params.token);
  if (!token || token.length > 200) return res.json({ files: [] });
  try {
    const r = await pool.query(
      `SELECT f.id, f.file_name AS "fileName", f.file_url AS "fileUrl", f.file_type AS "fileType", f.created_at AS "addedAt"
         FROM job_evidence_file f JOIN job_evidence e ON e.job_id = f.job_id
        WHERE e.link_token = $1 AND f.added_later ORDER BY f.id`, [token]);
    return res.json({ files: r.rows });
  } catch (e) {
    console.error("extra-media public:", e.code, e.message);
    return res.json({ files: [] });   // the report itself must still open
  }
});

module.exports = router;