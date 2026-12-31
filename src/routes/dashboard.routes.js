const express = require("express");
const authenticateToken = require("../middleware/authMiddleware");
const pool = require("../config/db");

// Home dashboard. Mount it in the server file:   app.use("/dashboard", require("./routes/dashboard.routes"));
// GET /dashboard/summary?range=1|7|30|90&departmentId=   -> everything the dashboard shows, in ONE call (real data only).
// Days are Sri Lanka days (Asia/Colombo). Timestamps without a time zone are read in the database session time zone, as they were written.
const router = express.Router();
const TZ = "Asia/Colombo";
const lt = (col) => `((${col} AT TIME ZONE current_setting('TimeZone')) AT TIME ZONE '${TZ}')::date`;   // timestamp (no zone) -> Colombo date
const ltz = (col) => `(${col} AT TIME ZONE '${TZ}')::date`;                                              // timestamptz -> Colombo date
const MAX_JOB = (j) => `(SELECT MAX(s.completed_at) FROM job_stage s WHERE s.job_id = ${j}.id)`;          // when a COMPLETED job was finished
const WARRANTY = (j) => `(EXISTS (SELECT 1 FROM job_repair_item r WHERE r.job_id = ${j}.id AND r.warranty_claim) OR EXISTS (SELECT 1 FROM job_spare_part sp WHERE sp.job_id = ${j}.id AND sp.warranty_claim))`;

const todayColombo = () => new Date().toLocaleDateString("en-CA", { timeZone: TZ });           // YYYY-MM-DD
const addDays = (iso, n) => { const d = new Date(`${iso}T00:00:00Z`); d.setUTCDate(d.getUTCDate() + n); return d.toISOString().slice(0, 10); };
const num = (v) => Number(v) || 0;
const round2 = (v) => Math.round(num(v) * 100) / 100;

// the "Job range value" buckets (upper limits, LKR); the last bucket is "Over 2M"
const EDGES = [0, 5000, 10000, 15000, 20000, 25000, 30000, 35000, 40000, 50000, 60000, 70000, 80000, 90000, 100000, 125000, 150000, 175000, 200000, 250000, 300000, 350000, 400000, 450000, 500000, 600000, 700000, 800000, 900000, 1000000, 1500000, 2000000, 1e15];
const kfmt = (v) => (v >= 1e6 ? `${+(v / 1e6).toFixed(3)}M` : v >= 1000 ? `${v / 1000}k` : String(v));
const BUCKETS = EDGES.slice(0, -1).map((a, i) => ({ from: a, to: EDGES[i + 1], label: i === EDGES.length - 2 ? "2M+" : `${kfmt(a)}-${kfmt(EDGES[i + 1])}` }));

router.get("/summary", authenticateToken, async (req, res) => {
  const n = [1, 7, 30, 90].includes(Number(req.query.range)) ? Number(req.query.range) : 7;
  const depRaw = Number(req.query.departmentId);
  const dep = Number.isInteger(depRaw) && depRaw > 0 ? depRaw : null;
  const today = todayColombo();
  const W = n === 1 ? 14 : n;                                   // days drawn in the charts
  const qFrom = addDays(today, -(Math.max(W, 2 * n) - 1));       // the series also covers the previous period, for the "vs before" numbers
  const from = addDays(today, -(n - 1)), prevFrom = addDays(today, -(2 * n - 1)), prevTo = addDays(today, -n);
  const histDays = Math.max(n, 30), histFrom = addDays(today, -(histDays - 1));
  const D = "($3::int IS NULL OR j.department_id = $3)";                       // department filter when the department is parameter $3
  const Dn = (p) => `($${p}::int IS NULL OR j.department_id = $${p})`;         // ... or parameter $p
  try {
    const [daily, open, appt, apptList, byDept, pipe, hist, repeat, repeatN, periods, recent, emp, depts, stageNames] = await Promise.all([
      // ---- one row per day: opened / completed jobs, invoiced, collected (real money only: CREDIT payments are not cash received), appointments, new customers
      pool.query(
        `WITH days AS (SELECT d::date AS day FROM generate_series($1::date, $2::date, interval '1 day') d),
           o AS (SELECT ${lt("j.created_at")} AS day, COUNT(*)::int AS v FROM job j WHERE ${D} AND ${lt("j.created_at")} BETWEEN $1 AND $2 GROUP BY 1),
           c AS (SELECT ${lt("x.m")} AS day, COUNT(*)::int AS v FROM (SELECT ${MAX_JOB("j")} AS m FROM job j WHERE j.status = 'COMPLETED' AND ${D}) x WHERE x.m IS NOT NULL AND ${lt("x.m")} BETWEEN $1 AND $2 GROUP BY 1),
           iv AS (SELECT ${ltz("i.created_at")} AS day, SUM(i.total) AS v FROM invoice i LEFT JOIN job j ON j.id = i.job_id WHERE i.status <> 'CANCELLED' AND ${D} AND ${ltz("i.created_at")} BETWEEN $1 AND $2 GROUP BY 1),
           pay AS (SELECT p.paid_at AS day, SUM(p.amount) AS v FROM invoice_payment p JOIN invoice i ON i.id = p.invoice_id LEFT JOIN job j ON j.id = i.job_id WHERE p.voided_at IS NULL AND UPPER(COALESCE(p.method, '')) <> 'CREDIT' AND ${D} AND p.paid_at BETWEEN $1 AND $2 GROUP BY 1),
           ap AS (SELECT a.appointment_date AS day, COUNT(*)::int AS v FROM job_appointment a WHERE a.status <> 'CANCELLED' AND a.no_show_at IS NULL AND ($3::int IS NULL OR a.department_id = $3) AND a.appointment_date BETWEEN $1 AND $2 GROUP BY 1),
           nc AS (SELECT ${lt("c.created_at")} AS day, COUNT(*)::int AS v FROM customer c WHERE ${lt("c.created_at")} BETWEEN $1 AND $2 GROUP BY 1)
         SELECT days.day::text AS day, COALESCE(o.v, 0) AS opened, COALESCE(c.v, 0) AS completed, COALESCE(iv.v, 0)::float AS invoiced, COALESCE(pay.v, 0)::float AS collected,
                COALESCE(ap.v, 0) AS appointments, COALESCE(nc.v, 0) AS "newCustomers"
           FROM days LEFT JOIN o USING (day) LEFT JOIN c USING (day) LEFT JOIN iv USING (day) LEFT JOIN pay USING (day) LEFT JOIN ap USING (day) LEFT JOIN nc USING (day) ORDER BY 1`, [qFrom, today, dep]),
      // ---- jobs still open at the end of each day (in progress)
      pool.query(
        `WITH days AS (SELECT d::date AS day FROM generate_series($1::date, $2::date, interval '1 day') d),
           jf AS (SELECT j.id, ${lt("j.created_at")} AS cday,
                         CASE WHEN j.status = 'COMPLETED' THEN ${lt(MAX_JOB("j"))} WHEN j.status = 'CANCELLED' THEN ${lt("j.updated_at")} END AS fday
                    FROM job j WHERE ${D})
         SELECT days.day::text AS day, COUNT(jf.id)::int AS v FROM days LEFT JOIN jf ON jf.cday <= days.day AND (jf.fday IS NULL OR jf.fday > days.day) GROUP BY days.day ORDER BY 1`, [qFrom, today, dep]),
      // ---- appointments: today / tomorrow / day after
      pool.query(
        `SELECT a.appointment_date::text AS day, COUNT(*)::int AS v FROM job_appointment a
          WHERE a.status <> 'CANCELLED' AND a.no_show_at IS NULL AND ($2::int IS NULL OR a.department_id = $2) AND a.appointment_date BETWEEN $1::date AND ($1::date + 2) GROUP BY 1`, [today, dep]),
      pool.query(
        `SELECT a.id, a.appointment_date::text AS day, to_char(a.appointment_time, 'HH24:MI') AS time, a.reg_no AS "regNo", c.customer_name AS customer, d.name AS department,
                CASE WHEN a.arrived_at IS NOT NULL THEN 'Arrived' WHEN a.job_id IS NOT NULL OR a.status = 'CONVERTED' THEN 'Job created' WHEN a.confirmed_at IS NOT NULL THEN 'Confirmed' ELSE 'Booked' END AS state
           FROM job_appointment a LEFT JOIN customer c ON c.id = a.customer_id LEFT JOIN department d ON d.id = a.department_id
          WHERE a.status <> 'CANCELLED' AND a.no_show_at IS NULL AND ($2::int IS NULL OR a.department_id = $2) AND a.appointment_date BETWEEN $1::date AND ($1::date + 1)
          ORDER BY a.appointment_date, a.appointment_time NULLS LAST, a.id LIMIT 8`, [today, dep]),
      // ---- open jobs by department (all departments; the filter does not apply, it is the overview)
      pool.query(`SELECT COALESCE(d.id, 0) AS id, COALESCE(d.name, 'No department') AS name, COUNT(*)::int AS v FROM job j LEFT JOIN department d ON d.id = j.department_id WHERE j.status = 'IN_PROGRESS' GROUP BY d.id, d.name ORDER BY v DESC, name`),
      pool.query(`SELECT j.current_stage_no AS stage, COUNT(*)::int AS v FROM job j WHERE j.status = 'IN_PROGRESS' AND ${Dn(1)} GROUP BY 1 ORDER BY 1`, [dep]),
      // ---- job value distribution (invoices of jobs)
      pool.query(
        `SELECT width_bucket(i.total::float8, $4::float8[]) AS b, COUNT(*)::int AS v FROM invoice i JOIN job j ON j.id = i.job_id
          WHERE i.status <> 'CANCELLED' AND i.total > 0 AND ${D} AND ${ltz("i.created_at")} BETWEEN $1 AND $2 GROUP BY 1`, [histFrom, today, dep, EDGES]),
      // ---- repeat customers: the same vehicle visited 2+ times in 90 days (warranty repairs and cancelled jobs are not counted)
      pool.query(
        `SELECT j.reg_no AS "regNo", MAX(c.customer_name) AS customer, COUNT(*)::int AS visits, MAX(${lt("j.created_at")})::text AS last
           FROM job j JOIN customer c ON c.id = j.customer_id
          WHERE j.status <> 'CANCELLED' AND j.reg_no IS NOT NULL AND btrim(j.reg_no) <> '' AND ${lt("j.created_at")} >= $1::date AND NOT ${WARRANTY("j")} AND ${Dn(2)}
          GROUP BY j.reg_no HAVING COUNT(*) >= 2 ORDER BY visits DESC, last DESC LIMIT 8`, [addDays(today, -89), dep]),
      pool.query(
        `SELECT COUNT(*)::int AS n FROM (SELECT j.reg_no FROM job j WHERE j.status <> 'CANCELLED' AND j.reg_no IS NOT NULL AND btrim(j.reg_no) <> '' AND ${lt("j.created_at")} >= $1::date AND NOT ${WARRANTY("j")} AND ${Dn(2)}
          GROUP BY j.reg_no HAVING COUNT(*) >= 2) x`, [addDays(today, -89), dep]),
      // ---- job report overview (fixed periods)
      pool.query(
        `WITH p(label, d0, d1) AS (VALUES ('Today', $1::date, $1::date), ('Last 7 days', $1::date - 6, $1::date), ('Last 30 days', $1::date - 29, $1::date)),
              jj AS (SELECT j.id, j.status, ${lt("j.created_at")} AS cday, CASE WHEN j.status = 'COMPLETED' THEN ${lt(MAX_JOB("j"))} END AS fday, ${WARRANTY("j")} AS warranty FROM job j WHERE ${Dn(2)})
         SELECT p.label, COUNT(*) FILTER (WHERE jj.cday BETWEEN p.d0 AND p.d1)::int AS total, COUNT(*) FILTER (WHERE jj.fday BETWEEN p.d0 AND p.d1)::int AS finished,
                COUNT(*) FILTER (WHERE jj.cday BETWEEN p.d0 AND p.d1 AND jj.status = 'IN_PROGRESS')::int AS ongoing, COUNT(*) FILTER (WHERE jj.cday BETWEEN p.d0 AND p.d1 AND jj.warranty)::int AS warranty
           FROM p CROSS JOIN jj GROUP BY p.label, p.d0 ORDER BY p.d0 DESC`, [today, dep]),
      pool.query(
        `SELECT j.id, j.job_no AS "jobNo", j.reg_no AS "regNo", c.customer_name AS customer, d.name AS department, j.status, j.current_stage_no AS stage, j.created_at AS "createdAt",
                (SELECT i.total::float FROM invoice i WHERE i.job_id = j.id AND i.status <> 'CANCELLED' ORDER BY i.id DESC LIMIT 1) AS invoice
           FROM job j JOIN customer c ON c.id = j.customer_id LEFT JOIN department d ON d.id = j.department_id WHERE ${Dn(1)} ORDER BY j.id DESC LIMIT 8`, [dep]),
      pool.query(`SELECT COUNT(*)::int AS n FROM employee WHERE status IN ('Active', 'Probation')`),
      pool.query(`SELECT id, name FROM department WHERE is_active AND show_in_job_stage ORDER BY sort_order, id`),
      pool.query(`SELECT stage_no AS no, name FROM job_stage_master`),
    ]);

    const sName = Object.fromEntries(stageNames.rows.map((x) => [x.no, x.name]));
    const rows = daily.rows.map((r) => ({ ...r, invoiced: round2(r.invoiced), collected: round2(r.collected) }));
    const openMap = Object.fromEntries(open.rows.map((r) => [r.day, r.v]));
    const series = rows.filter((r) => r.day >= addDays(today, -(W - 1)));             // what the charts draw
    const inRange = (r) => r.day >= from && r.day <= today, inPrev = (r) => r.day >= prevFrom && r.day <= prevTo;
    const sum = (f, k) => rows.filter(f).reduce((a, r) => a + num(r[k]), 0);
    const cur = (k) => sum(inRange, k), prev = (k) => sum(inPrev, k);
    const openNow = num(openMap[today]), openBefore = num(openMap[addDays(from, -1)]);
    const kpi = (key, value, before, extra = {}) => ({ key, value, before, ...extra });
    const apptBy = Object.fromEntries(appt.rows.map((r) => [r.day, r.v]));
    const bucketCounts = BUCKETS.map((b, i) => ({ ...b, count: num(hist.rows.find((x) => x.b === i + 1)?.v) }));
    return res.json({
      generatedAt: new Date().toISOString(), today, range: n, from, histDays, departmentId: dep, departments: depts.rows,
      kpis: [
        kpi("jobsOpened", cur("opened"), prev("opened"), { spark: series.map((r) => r.opened) }),
        kpi("inProgress", openNow, openBefore, { spark: series.map((r) => num(openMap[r.day])) }),
        kpi("invoiced", round2(cur("invoiced")), round2(prev("invoiced")), { money: true, spark: series.map((r) => r.invoiced) }),
        kpi("collected", round2(cur("collected")), round2(prev("collected")), { money: true, spark: series.map((r) => r.collected), ofInvoiced: cur("invoiced") > 0 ? Math.round((cur("collected") / cur("invoiced")) * 100) : null }),
        kpi("appointments", num(apptBy[today]), null, { spark: series.map((r) => r.appointments), tomorrow: num(apptBy[addDays(today, 1)]) }),
        kpi("newCustomers", cur("newCustomers"), prev("newCustomers"), { spark: series.map((r) => r.newCustomers) }),
      ],
      trend: series.map((r) => ({ day: r.day, opened: r.opened, completed: r.completed })),
      revenue: series.map((r) => ({ day: r.day, invoiced: r.invoiced, collected: r.collected })),
      byDepartment: byDept.rows, openJobs: byDept.rows.reduce((a, r) => a + r.v, 0),
      pipeline: pipe.rows.map((r) => ({ stage: r.stage, name: sName[r.stage] || `Stage ${r.stage}`, count: r.v })),
      valueDistribution: bucketCounts, valueTotal: bucketCounts.reduce((a, b) => a + b.count, 0),
      appointments: { today: num(apptBy[today]), tomorrow: num(apptBy[addDays(today, 1)]), dayAfter: num(apptBy[addDays(today, 2)]), upcoming: apptList.rows.map((a) => ({ ...a, isToday: a.day === today })) },
      customers: { newToday: num(rows.find((r) => r.day === today)?.newCustomers), newInRange: cur("newCustomers"), repeatCount: repeatN.rows[0].n, repeat: repeat.rows },
      overview: periods.rows,
      recentJobs: recent.rows.map((r) => ({ ...r, stageName: r.status === "COMPLETED" ? "Completed" : r.status === "CANCELLED" ? "Cancelled" : sName[r.stage] || `Stage ${r.stage}` })),
      activeEmployees: emp.rows[0].n,
    });
  } catch (e) { console.error("dashboard summary:", e.code, e.message, e.where || ""); return res.status(500).json({ message: "Server error" }); }
});

module.exports = router;