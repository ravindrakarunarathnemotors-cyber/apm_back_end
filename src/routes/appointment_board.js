// Appointments dashboard API   ->   save as  <your backend routes folder>\appointment_board.routes.js   (next to customer.routes.js)
// customer.routes.js mounts it (router.use(apptBoard)), so no change in app.js is needed.
//
//   GET  /api/appointments?status=&search=&from=&to=&department=&consultant=&flow=&sort=   list (flow: UNCONFIRMED | CONFIRMED | ARRIVED | LATE)
//   GET  /api/appointments/meta            departments, consultants, settings, opening hours
//   GET  /api/appointments/stats?from=&to= KPI counts + analytics
//   GET  /api/appointments/capacity?date=&time=&department=&exclude=   how full a slot is
//   PUT  /api/appointments/settings        { slotCapacity, autoRemind }   (administrator only)
//   PATCH /api/appointments/:id            edit / reschedule  { date, time, departmentId, consultantId, salesOfficer, matter, notes, notify, force }
//   POST /api/appointments/:id/action      { action: confirm | unconfirm | arrived | unarrived | no_show | reopen | remind | cancel | reassign, reason?, consultantId? }
//   POST /api/appointments/bulk            { ids: [], action, reason?, consultantId? }
//   GET  /api/appointments/customers?q=    customer search for "New appointment" (name / phone / NIC / vehicle no) with the customer's vehicles
//   POST /api/appointments/new             { customerId, vehicleId | regNo, consultantId, date, time, departmentId, salesOfficer, matter, notes, notify, force }
//   GET  /api/appointments/:id/history     timeline of the appointment
// Tables (created by themselves): new columns on job_appointment, job_appointment_log, appointment_setting.
const express = require("express");

module.exports = function createAppointmentBoard(deps) {
  const { pool, authenticateToken, ensureAppointments, ownJobsOf, canOpenAppointment, currentUserId, clean, toInt, getSms, sendPushToUser, apptNo, fmtApptDate } = deps;
  const router = express.Router();

  const OPEN_TIME = "08:00", CLOSE_TIME = "18:00";   // same hours as the registration form
  const isDate = (v) => /^\d{4}-\d{2}-\d{2}$/.test(String(v || "")) && !Number.isNaN(Date.parse(v));
  const isTime = (v) => /^\d{2}:\d{2}$/.test(String(v || "")) && String(v) >= OPEN_TIME && String(v) <= CLOSE_TIME;
  const dayOrNull = (v) => (isDate(v) ? String(v) : null);

  /* ---------------------------------------------------------------- tables */
  let boardReady = null;
  const ensureBoard = () => (boardReady ||= ensureAppointments().then(() => pool.query(`
    ALTER TABLE job_appointment
      ADD COLUMN IF NOT EXISTS confirmed_at TIMESTAMP, ADD COLUMN IF NOT EXISTS confirmed_by INTEGER,
      ADD COLUMN IF NOT EXISTS arrived_at TIMESTAMP, ADD COLUMN IF NOT EXISTS arrived_by INTEGER,
      ADD COLUMN IF NOT EXISTS no_show_at TIMESTAMP, ADD COLUMN IF NOT EXISTS notes TEXT,
      ADD COLUMN IF NOT EXISTS reminder_day_at TIMESTAMP, ADD COLUMN IF NOT EXISTS reminder_2h_at TIMESTAMP, ADD COLUMN IF NOT EXISTS reminder_manual_at TIMESTAMP,
      ADD COLUMN IF NOT EXISTS reschedule_count INTEGER NOT NULL DEFAULT 0;
    CREATE TABLE IF NOT EXISTS job_appointment_log (
      id SERIAL PRIMARY KEY, appointment_id INTEGER NOT NULL, action TEXT NOT NULL, detail TEXT, user_id INTEGER, created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP);
    CREATE INDEX IF NOT EXISTS job_appointment_log_idx ON job_appointment_log (appointment_id, id);
    CREATE TABLE IF NOT EXISTS appointment_setting (name TEXT PRIMARY KEY, value TEXT);`)).catch((e) => { boardReady = null; throw e; }));

  // history line (never breaks the request that calls it)
  async function logAppt(id, action, detail, userId) {
    try { await ensureBoard(); await pool.query("INSERT INTO job_appointment_log (appointment_id, action, detail, user_id) VALUES ($1, $2, $3, $4)", [id, action, detail || null, userId ?? null]); }
    catch (e) { console.error("appointment log:", e.message); }
  }

  async function getSettings() {
    const r = await pool.query("SELECT name, value FROM appointment_setting");
    const m = Object.fromEntries(r.rows.map((x) => [x.name, x.value]));
    return { slotCapacity: Math.min(50, Math.max(1, parseInt(m.slot_capacity, 10) || 3)), autoRemind: m.auto_remind === "true" };
  }
  const isAdminUser = async (uid) => Number.isInteger(uid) && Number((await pool.query("SELECT role_id FROM admin_user WHERE id = $1", [uid])).rows[0]?.role_id) === 1;
  const nameOf = async (id) => (id ? (await pool.query("SELECT trim(concat(first_name, ' ', last_name)) AS n FROM admin_user WHERE id = $1", [id])).rows[0]?.n || `#${id}` : "-");
  const deptNameOf = async (id) => (id ? (await pool.query("SELECT name FROM department WHERE id = $1", [id])).rows[0]?.name || `#${id}` : "No department");
  const dbNow = async () => (await pool.query("SELECT to_char(now(), 'YYYY-MM-DD') AS d, to_char(now(), 'HH24:MI') AS t")).rows[0];

  // how many waiting appointments sit in the same hour (same department) as this slot
  async function slotInfo({ date, time, departmentId, excludeId }) {
    const cap = (await getSettings()).slotCapacity;
    if (!date || !time) return { count: 0, capacity: cap, full: false };
    const r = await pool.query(
      `SELECT count(*)::int AS n FROM job_appointment
        WHERE status = 'PENDING' AND appointment_date = $1::date AND appointment_time IS NOT NULL
          AND extract(hour FROM appointment_time) = extract(hour FROM $2::time)
          AND department_id IS NOT DISTINCT FROM $3::int AND ($4::int IS NULL OR id <> $4::int)`,
      [date, time, departmentId ?? null, excludeId ?? null]);
    return { count: r.rows[0].n, capacity: cap, full: r.rows[0].n >= cap };
  }

  /* ---------------------------------------------------------------- SMS */
  async function smsTo(customerId, build, kind) {
    try {
      const sms = getSms();
      if (!sms?.sendSms) return { sent: false, error: "The SMS service was not found" };
      sms.setPool?.(pool);
      const c = (await pool.query("SELECT customer_name, contact_number FROM customer WHERE id = $1", [customerId])).rows[0];
      if (!c || !clean(c.contact_number)) return { sent: false, error: "The customer has no phone number" };
      const company = (await sms.getSmsSettings?.().catch(() => null))?.companyName || "KARUNARATHNE AUTO ZONE";
      const first = String(c.customer_name || "").trim().split(/\s+/)[0] || "Customer";
      const out = await sms.sendSms(c.contact_number, build(first, company), { kind });
      return { sent: !!out?.sent, error: out?.sent ? undefined : (out?.error || "The SMS was not sent") };
    } catch (e) { console.error("appointment sms:", e.message); return { sent: false, error: "Could not send the SMS" }; }
  }
  const reminderText = (a) => (first, company) => `Dear ${first}, this is a reminder of your appointment for ${a.reg_no} on ${fmtApptDate(a.appointment_date, a.appointment_time)}. Please bring your vehicle on time. ${company}.`;
  const rescheduleText = (reg, date, time) => (first, company) => `Dear ${first}, your appointment for ${reg} has been moved to ${fmtApptDate(date, time)}. Thank you for choosing ${company}.`;

  /* ---------------------------------------------------------------- list */
  const SELECT = `SELECT a.id, a.status, a.reg_no AS "regNo", a.appointment_date::text AS "appointmentDate", left(a.appointment_time::text, 5) AS "appointmentTime",
         a.sales_officer AS "salesOfficer", a.matter, a.notes, a.customer_id AS "customerId", a.vehicle_id AS "vehicleId", a.consultant_id AS "consultantId",
         a.department_id AS "departmentId", a.job_id AS "jobId",
         c.customer_name AS "customerName", c.contact_number AS phone, trim(concat(u.first_name, ' ', u.last_name)) AS "consultantName",
         d.name AS "departmentName", j.job_no AS "jobNo", v.vehicle_type AS "vehicleType",
         a.created_at AS "createdAt", trim(concat(cb.first_name, ' ', cb.last_name)) AS "createdByName", a.cancel_reason AS "cancelReason",
         a.confirmed_at AS "confirmedAt", a.arrived_at AS "arrivedAt", a.no_show_at AS "noShowAt",
         GREATEST(a.reminder_day_at, a.reminder_2h_at, a.reminder_manual_at) AS "reminderAt", a.reschedule_count AS "rescheduleCount",
         (a.status = 'PENDING' AND (a.appointment_date < CURRENT_DATE OR (a.appointment_date = CURRENT_DATE AND a.appointment_time IS NOT NULL AND a.appointment_time < localtime))) AS late
    FROM job_appointment a
    JOIN customer c ON c.id = a.customer_id
    LEFT JOIN admin_user u ON u.id = a.consultant_id
    LEFT JOIN admin_user cb ON cb.id = a.created_by
    LEFT JOIN department d ON d.id = a.department_id
    LEFT JOIN job j ON j.id = a.job_id
    LEFT JOIN customer_vehicle v ON v.id = a.vehicle_id`;
  const LATE_SQL = "(a.status = 'PENDING' AND (a.appointment_date < CURRENT_DATE OR (a.appointment_date = CURRENT_DATE AND a.appointment_time IS NOT NULL AND a.appointment_time < localtime)))";

  router.get("/appointments", authenticateToken, async (req, res) => {
    try {
      await ensureBoard();
      const own = await ownJobsOf(req);   // a consultant sees only his own appointments
      if (own === -1) return res.json({ rows: [] });
      const status = ["PENDING", "CONVERTED", "CANCELLED", "NO_SHOW", "ALL"].includes(req.query.status) ? req.query.status : "PENDING";
      const search = String(req.query.search || "").trim().slice(0, 60).replace(/[\\%_]/g, "\\$&");
      const params = [], w = [];
      const add = (v) => { params.push(v); return `$${params.length}`; };
      if (status !== "ALL") w.push(`a.status = ${add(status)}::text`);
      if (own !== null) w.push(`a.consultant_id = ${add(own)}::int`);
      if (search) { const p = add(search); w.push(`(a.reg_no ILIKE '%' || ${p}::text || '%' OR c.customer_name ILIKE '%' || ${p}::text || '%' OR c.contact_number ILIKE '%' || ${p}::text || '%' OR ('APT-' || lpad(a.id::text, 5, '0')) ILIKE '%' || ${p}::text || '%')`); }
      const from = dayOrNull(req.query.from), to = dayOrNull(req.query.to);
      if (from) w.push(`a.appointment_date >= ${add(from)}::date`);
      if (to) w.push(`a.appointment_date <= ${add(to)}::date`);
      if (String(req.query.department) === "none") w.push("a.department_id IS NULL");
      else if (Number.isInteger(toInt(req.query.department))) w.push(`a.department_id = ${add(toInt(req.query.department))}::int`);
      if (Number.isInteger(toInt(req.query.consultant))) w.push(`a.consultant_id = ${add(toInt(req.query.consultant))}::int`);
      const flow = String(req.query.flow || "");
      if (flow === "ARRIVED") w.push("(a.status = 'PENDING' AND a.arrived_at IS NOT NULL)");
      else if (flow === "CONFIRMED") w.push("(a.status = 'PENDING' AND a.confirmed_at IS NOT NULL AND a.arrived_at IS NULL)");
      else if (flow === "UNCONFIRMED") w.push("(a.status = 'PENDING' AND a.confirmed_at IS NULL)");
      else if (flow === "LATE") w.push(LATE_SQL);
      const order = req.query.sort === "asc"
        ? "a.appointment_date ASC, a.appointment_time ASC NULLS LAST, a.id ASC"
        : "(a.status = 'PENDING') DESC, CASE WHEN a.status = 'PENDING' THEN a.appointment_date END ASC, a.appointment_date DESC, a.appointment_time ASC NULLS LAST, a.id DESC";
      const r = await pool.query(`${SELECT} ${w.length ? `WHERE ${w.join(" AND ")}` : ""} ORDER BY ${order} LIMIT 1000`, params);
      return res.json({ rows: r.rows.map((x) => ({ ...x, appointmentNo: apptNo(x.id) })) });
    } catch (e) { console.error("Error loading appointments:", e); return res.status(500).json({ message: "Server error" }); }
  });

  router.get("/appointments/meta", authenticateToken, async (req, res) => {
    try {
      await ensureBoard();
      const own = await ownJobsOf(req);
      const [deps, cons, settings] = await Promise.all([
        pool.query("SELECT id, name FROM department WHERE is_active AND show_in_job_stage ORDER BY sort_order, id").catch(() => ({ rows: [] })),
        pool.query("SELECT id, trim(concat(first_name, ' ', last_name)) AS name FROM admin_user WHERE role_id = 2 AND lower(status) = 'active' ORDER BY first_name, last_name"),
        getSettings(),
      ]);
      return res.json({ departments: deps.rows, consultants: cons.rows, settings, scope: own === null ? "all" : "own", isAdmin: await isAdminUser(currentUserId(req)), openTime: OPEN_TIME, closeTime: CLOSE_TIME });
    } catch (e) { console.error("Error loading appointment meta:", e); return res.status(500).json({ message: "Server error" }); }
  });

  router.get("/appointments/capacity", authenticateToken, async (req, res) => {
    try {
      await ensureBoard();
      const date = dayOrNull(req.query.date), time = /^\d{2}:\d{2}$/.test(String(req.query.time || "")) ? String(req.query.time) : null;
      const dept = toInt(req.query.department), ex = toInt(req.query.exclude);
      return res.json(await slotInfo({ date, time, departmentId: Number.isInteger(dept) ? dept : null, excludeId: Number.isInteger(ex) ? ex : null }));
    } catch (e) { console.error("Error loading the slot:", e); return res.status(500).json({ message: "Server error" }); }
  });

  router.put("/appointments/settings", authenticateToken, async (req, res) => {
    try {
      await ensureBoard();
      if (!(await isAdminUser(currentUserId(req)))) return res.status(403).json({ message: "Only an administrator can change the appointment settings" });
      const cap = toInt(req.body?.slotCapacity);
      if (!Number.isInteger(cap) || cap < 1 || cap > 50) return res.status(400).json({ message: "Slot capacity must be 1 to 50" });
      const up = "INSERT INTO appointment_setting (name, value) VALUES ($1, $2) ON CONFLICT (name) DO UPDATE SET value = EXCLUDED.value";
      await pool.query(up, ["slot_capacity", String(cap)]);
      await pool.query(up, ["auto_remind", req.body?.autoRemind ? "true" : "false"]);
      return res.json({ settings: await getSettings() });
    } catch (e) { console.error("Error saving the appointment settings:", e); return res.status(500).json({ message: "Server error" }); }
  });

  /* ---------------------------------------------------------------- stats */
  router.get("/appointments/stats", authenticateToken, async (req, res) => {
    try {
      await ensureBoard();
      const own = await ownJobsOf(req);
      if (own === -1) return res.json({ live: {}, range: {}, byDepartment: [], byConsultant: [], byDay: [], byHour: [], reasons: [] });
      let to = dayOrNull(req.query.to), from = dayOrNull(req.query.from);
      const now = await dbNow();
      if (!to) to = now.d;
      if (!from) { const d = new Date(`${to}T00:00:00`); d.setDate(d.getDate() - 29); from = d.toLocaleDateString("sv-SE"); }
      if (from > to) [from, to] = [to, from];
      const spanDays = Math.round((new Date(`${to}T00:00:00`) - new Date(`${from}T00:00:00`)) / 86400000) + 1;
      if (spanDays > 120) { const d = new Date(`${to}T00:00:00`); d.setDate(d.getDate() - 119); from = d.toLocaleDateString("sv-SE"); }
      const R = "($1::int IS NULL OR a.consultant_id = $1::int) AND a.appointment_date BETWEEN $2::date AND $3::date";
      const P = [own, from, to];
      const cnt = `count(*)::int AS total, count(*) FILTER (WHERE a.status = 'CONVERTED')::int AS converted, count(*) FILTER (WHERE a.status = 'CANCELLED')::int AS cancelled,
                   count(*) FILTER (WHERE a.status = 'NO_SHOW')::int AS "noShow", count(*) FILTER (WHERE a.status = 'PENDING')::int AS pending`;
      const [live, range, dep, con, day, hour, reasons] = await Promise.all([
        pool.query(`SELECT count(*) FILTER (WHERE a.status = 'PENDING')::int AS pending,
                           count(*) FILTER (WHERE a.status = 'PENDING' AND a.appointment_date = CURRENT_DATE)::int AS today,
                           count(*) FILTER (WHERE a.status = 'PENDING' AND a.appointment_date = CURRENT_DATE + 1)::int AS tomorrow,
                           count(*) FILTER (WHERE ${LATE_SQL})::int AS late,
                           count(*) FILTER (WHERE a.status = 'PENDING' AND a.arrived_at IS NOT NULL)::int AS arrived,
                           count(*) FILTER (WHERE a.status = 'PENDING' AND a.confirmed_at IS NULL AND a.appointment_date BETWEEN CURRENT_DATE AND CURRENT_DATE + 1)::int AS unconfirmed
                      FROM job_appointment a WHERE ($1::int IS NULL OR a.consultant_id = $1::int)`, [own]),
        pool.query(`SELECT ${cnt} FROM job_appointment a WHERE ${R}`, P),
        pool.query(`SELECT COALESCE(d.name, 'No department') AS name, ${cnt} FROM job_appointment a LEFT JOIN department d ON d.id = a.department_id WHERE ${R} GROUP BY 1 ORDER BY 2 DESC LIMIT 12`, P),
        pool.query(`SELECT COALESCE(NULLIF(trim(concat(u.first_name, ' ', u.last_name)), ''), 'Unassigned') AS name, ${cnt} FROM job_appointment a LEFT JOIN admin_user u ON u.id = a.consultant_id WHERE ${R} GROUP BY 1 ORDER BY 2 DESC LIMIT 12`, P),
        pool.query(`SELECT a.appointment_date::text AS date, ${cnt} FROM job_appointment a WHERE ${R} GROUP BY 1 ORDER BY 1`, P),
        pool.query(`SELECT extract(hour FROM a.appointment_time)::int AS hour, count(*)::int AS total FROM job_appointment a WHERE ${R} AND a.appointment_time IS NOT NULL GROUP BY 1 ORDER BY 1`, P),
        pool.query(`SELECT a.cancel_reason AS reason, count(*)::int AS n FROM job_appointment a WHERE ${R} AND a.status = 'CANCELLED' AND a.cancel_reason IS NOT NULL GROUP BY 1 ORDER BY 2 DESC LIMIT 6`, P),
      ]);
      const rg = range.rows[0], finished = rg.converted + rg.cancelled + rg.noShow;
      return res.json({
        from, to, live: live.rows[0],
        range: { ...rg, finished, conversionRate: finished ? Math.round((1000 * rg.converted) / finished) / 10 : null, noShowRate: finished ? Math.round((1000 * rg.noShow) / finished) / 10 : null },
        byDepartment: dep.rows, byConsultant: con.rows, byDay: day.rows, byHour: hour.rows, reasons: reasons.rows,
      });
    } catch (e) { console.error("Error loading appointment stats:", e); return res.status(500).json({ message: "Server error" }); }
  });

  /* ---------------------------------------------------------------- new appointment (booked from the dashboard) */
  router.get("/appointments/customers", authenticateToken, async (req, res) => {
    const q = String(req.query.q || "").trim().slice(0, 60);
    if (q.length < 2) return res.json({ rows: [] });
    try {
      const esc = q.replace(/[\\%_]/g, "\\$&");
      const r = await pool.query(
        `SELECT c.id, c.erp_customer_id AS "customerId", c.customer_name AS name, c.contact_number AS phone,
                COALESCE((SELECT json_agg(json_build_object('id', v.id, 'regNo', v.reg_no, 'vehicleType', COALESCE(v.vehicle_type, '')) ORDER BY v.id) FROM customer_vehicle v WHERE v.customer_id = c.id), '[]'::json) AS vehicles
           FROM customer c
          WHERE c.customer_name ILIKE $1 OR c.contact_number ILIKE $1 OR c.alt_contact_number ILIKE $1 OR c.nic_passport_no ILIKE $1
             OR EXISTS (SELECT 1 FROM customer_vehicle v WHERE v.customer_id = c.id AND regexp_replace(lower(v.reg_no), '[\\s-]', '', 'g') LIKE $2)
          ORDER BY c.customer_name LIMIT 10`,
        [`%${esc}%`, `%${esc.toLowerCase().replace(/[\s-]/g, "")}%`]);
      return res.json({ rows: r.rows });
    } catch (e) { console.error("Error searching customers for an appointment:", e); return res.status(500).json({ message: "Server error" }); }
  });

  router.post("/appointments/new", authenticateToken, async (req, res) => {
    const uid = currentUserId(req), b = req.body || {};
    try {
      await ensureBoard();
      const own = await ownJobsOf(req);
      if (own === -1) return res.status(403).json({ message: "Your session is not valid. Please log in again." });
      const customerId = toInt(b.customerId);
      if (!Number.isInteger(customerId)) return res.status(400).json({ message: "Select the customer" });
      const cust = (await pool.query("SELECT id FROM customer WHERE id = $1", [customerId])).rows[0];
      if (!cust) return res.status(404).json({ message: "Customer not found" });
      const consultantId = own !== null ? own : toInt(b.consultantId);   // a consultant books for himself
      if (!Number.isInteger(consultantId) || !(await pool.query("SELECT 1 FROM admin_user WHERE id = $1 AND role_id = 2 AND lower(status) = 'active'", [consultantId])).rowCount) return res.status(400).json({ message: "Select the consultant" });
      const date = String(b.date || ""), time = String(b.time || "");
      if (!isDate(date)) return res.status(400).json({ message: "Select the appointment date" });
      if (!isTime(time)) return res.status(400).json({ message: `Select a time between ${OPEN_TIME} and ${CLOSE_TIME}` });
      const now = await dbNow();
      if (date < now.d) return res.status(400).json({ message: "The appointment date cannot be in the past" });
      if (date === now.d && time <= now.t) return res.status(400).json({ message: "That time has already passed today. Choose a later time" });
      let departmentId = null;
      if (clean(b.departmentId) !== null) {
        departmentId = toInt(b.departmentId);
        if (!Number.isInteger(departmentId) || !(await pool.query("SELECT 1 FROM department WHERE id = $1 AND is_active", [departmentId])).rowCount) return res.status(400).json({ message: "Invalid department" });
      }
      // the vehicle: one of the customer's vehicles, or a new registration number (added to the customer)
      let vehicle;
      const vid = toInt(b.vehicleId);
      if (Number.isInteger(vid)) {
        vehicle = (await pool.query("SELECT id, reg_no FROM customer_vehicle WHERE id = $1 AND customer_id = $2", [vid, customerId])).rows[0];
        if (!vehicle) return res.status(404).json({ message: "Vehicle not found for this customer" });
      } else {
        const reg = clean(b.regNo)?.toUpperCase().slice(0, 20);
        if (!reg) return res.status(400).json({ message: "Select the vehicle or type the registration number" });
        vehicle = (await pool.query("INSERT INTO customer_vehicle (customer_id, reg_no) VALUES ($1, $2) ON CONFLICT (customer_id, reg_no) DO UPDATE SET reg_no = EXCLUDED.reg_no RETURNING id, reg_no", [customerId, reg])).rows[0];
      }
      const dup = (await pool.query("SELECT id FROM job_appointment WHERE vehicle_id = $1 AND appointment_date = $2::date AND status = 'PENDING'", [vehicle.id, date])).rows[0];
      if (dup) return res.status(409).json({ message: `${vehicle.reg_no} already has a waiting appointment on that day (${apptNo(dup.id)})` });
      if (b.force !== true) {
        const sl = await slotInfo({ date, time, departmentId });
        if (sl.full) return res.status(409).json({ code: "CAPACITY", message: `This hour is full (${sl.count} of ${sl.capacity} booked)`, count: sl.count, capacity: sl.capacity });
      }
      const r = await pool.query(
        `INSERT INTO job_appointment (customer_id, vehicle_id, consultant_id, reg_no, appointment_date, appointment_time, department_id, sales_officer, matter, notes, created_by)
         VALUES ($1, $2, $3, $4, $5::date, $6::time, $7, $8, $9, $10, $11) RETURNING id`,
        [customerId, vehicle.id, consultantId, vehicle.reg_no, date, time, departmentId, clean(b.salesOfficer)?.slice(0, 100) || null, clean(b.matter)?.slice(0, 1000) || null, clean(b.notes)?.slice(0, 1000) || null, uid]);
      const id = r.rows[0].id;
      await logAppt(id, "BOOKED", `Booked from the dashboard for ${fmtApptDate(date, time)}`, uid);
      sendPushToUser(consultantId, { title: "New appointment", body: `${vehicle.reg_no} · ${fmtApptDate(date, time)}`, tag: `new-appt-${id}` });
      let sms = null;
      if (b.notify !== false) {
        sms = await smsTo(customerId, (first, company) => `Dear ${first}, your appointment for ${vehicle.reg_no} on ${fmtApptDate(date, time)} is confirmed. Please bring your vehicle on time. Thank you for choosing ${company}.`, "appointment");
        if (sms.sent) await logAppt(id, "SMS_SENT", "Confirmation SMS sent to the customer", uid);
      }
      return res.status(201).json({ message: "Appointment created", appointment: { id, appointmentNo: apptNo(id), regNo: vehicle.reg_no }, sms });
    } catch (e) { console.error("Error creating the appointment:", e); return res.status(500).json({ message: "Server error" }); }
  });

  /* ---------------------------------------------------------------- history */
  router.get("/appointments/:id/history", authenticateToken, async (req, res) => {
    const id = toInt(req.params.id);
    if (!Number.isInteger(id)) return res.status(400).json({ message: "Invalid appointment" });
    try {
      await ensureBoard();
      const a = (await pool.query("SELECT id, consultant_id FROM job_appointment WHERE id = $1", [id])).rows[0];
      if (!a) return res.status(404).json({ message: "Appointment not found" });
      if (!(await canOpenAppointment(req, a))) return res.status(403).json({ message: "This appointment belongs to another consultant" });
      const r = await pool.query(
        `SELECT l.id, l.action, l.detail, l.created_at AS "createdAt", trim(concat(u.first_name, ' ', u.last_name)) AS "userName"
           FROM job_appointment_log l LEFT JOIN admin_user u ON u.id = l.user_id WHERE l.appointment_id = $1 ORDER BY l.id DESC LIMIT 100`, [id]);
      return res.json({ rows: r.rows });
    } catch (e) { console.error("Error loading the appointment history:", e); return res.status(500).json({ message: "Server error" }); }
  });

  /* ---------------------------------------------------------------- one action (also used by bulk) */
  const STATE_MSG = { CONVERTED: "A job was already created for this appointment", CANCELLED: "This appointment is cancelled", NO_SHOW: "This appointment is marked as a no-show. Reopen it first" };
  async function applyAction(req, uid, id, action, body) {
    const a = (await pool.query("SELECT *, appointment_date::text AS d, left(appointment_time::text, 5) AS t FROM job_appointment WHERE id = $1", [id])).rows[0];
    if (!a) return { code: 404, message: "Appointment not found" };
    if (!(await canOpenAppointment(req, a))) return { code: 403, message: "This appointment belongs to another consultant" };
    const waiting = a.status === "PENDING";
    const need = () => ({ code: 409, message: STATE_MSG[a.status] || "Not allowed for this appointment" });
    switch (action) {
      case "confirm":
        if (!waiting) return need();
        await pool.query("UPDATE job_appointment SET confirmed_at = COALESCE(confirmed_at, CURRENT_TIMESTAMP), confirmed_by = COALESCE(confirmed_by, $2), updated_at = CURRENT_TIMESTAMP WHERE id = $1", [id, uid]);
        await logAppt(id, "CONFIRMED", "Confirmed with the customer", uid); return { ok: true };
      case "unconfirm":
        if (!waiting) return need();
        await pool.query("UPDATE job_appointment SET confirmed_at = NULL, confirmed_by = NULL, arrived_at = NULL, arrived_by = NULL, updated_at = CURRENT_TIMESTAMP WHERE id = $1", [id]);
        await logAppt(id, "UNCONFIRMED", "Confirmation removed", uid); return { ok: true };
      case "arrived":
        if (!waiting) return need();
        await pool.query("UPDATE job_appointment SET arrived_at = CURRENT_TIMESTAMP, arrived_by = $2, confirmed_at = COALESCE(confirmed_at, CURRENT_TIMESTAMP), confirmed_by = COALESCE(confirmed_by, $2), updated_at = CURRENT_TIMESTAMP WHERE id = $1", [id, uid]);
        await logAppt(id, "ARRIVED", "The customer arrived", uid);
        if (a.consultant_id) sendPushToUser(a.consultant_id, { title: "Customer arrived", body: `${a.reg_no} · ${apptNo(id)}. Create the job.`, tag: `appt-arrived-${id}` });
        return { ok: true };
      case "unarrived":
        if (!waiting) return need();
        await pool.query("UPDATE job_appointment SET arrived_at = NULL, arrived_by = NULL, updated_at = CURRENT_TIMESTAMP WHERE id = $1", [id]);
        await logAppt(id, "ARRIVED_UNDONE", "Arrival removed", uid); return { ok: true };
      case "no_show":
        if (!waiting) return need();
        await pool.query("UPDATE job_appointment SET status = 'NO_SHOW', no_show_at = CURRENT_TIMESTAMP, updated_at = CURRENT_TIMESTAMP WHERE id = $1", [id]);
        await logAppt(id, "NO_SHOW", "Marked as no-show", uid); return { ok: true };
      case "reopen":
        if (a.status !== "NO_SHOW" && a.status !== "CANCELLED") return { code: 409, message: a.status === "CONVERTED" ? STATE_MSG.CONVERTED : "This appointment is already waiting" };
        await pool.query("UPDATE job_appointment SET status = 'PENDING', no_show_at = NULL, cancel_reason = NULL, cancelled_at = NULL, cancelled_by = NULL, updated_at = CURRENT_TIMESTAMP WHERE id = $1", [id]);
        await logAppt(id, "REOPENED", `Reopened (was ${a.status === "NO_SHOW" ? "no-show" : "cancelled"})`, uid); return { ok: true };
      case "cancel": {
        const reason = clean(body?.reason)?.slice(0, 300);
        if (!reason) return { code: 400, message: "Select or type the cancel reason" };
        if (!waiting) return need();
        await pool.query("UPDATE job_appointment SET status = 'CANCELLED', cancel_reason = $2, cancelled_at = CURRENT_TIMESTAMP, cancelled_by = $3, updated_at = CURRENT_TIMESTAMP WHERE id = $1", [id, reason, uid]);
        await logAppt(id, "CANCELLED", reason, uid); return { ok: true };
      }
      case "remind": {
        if (!waiting) return need();
        const out = await smsTo(a.customer_id, reminderText({ reg_no: a.reg_no, appointment_date: a.d, appointment_time: a.t }), "appointmentReminder");
        if (out.sent) { await pool.query("UPDATE job_appointment SET reminder_manual_at = CURRENT_TIMESTAMP WHERE id = $1", [id]); await logAppt(id, "REMINDER_SENT", "SMS reminder sent to the customer", uid); }
        return out.sent ? { ok: true, sent: true } : { code: 502, message: out.error || "The SMS was not sent" };
      }
      case "reassign": {
        const cid = toInt(body?.consultantId);
        if (!Number.isInteger(cid)) return { code: 400, message: "Select the consultant" };
        if (!waiting) return need();
        if (!(await pool.query("SELECT 1 FROM admin_user WHERE id = $1 AND role_id = 2 AND lower(status) = 'active'", [cid])).rowCount) return { code: 400, message: "Invalid consultant" };
        if (Number(a.consultant_id) === cid) return { ok: true };
        await pool.query("UPDATE job_appointment SET consultant_id = $2, updated_at = CURRENT_TIMESTAMP WHERE id = $1", [id, cid]);
        await logAppt(id, "REASSIGNED", `Consultant ${await nameOf(a.consultant_id)} → ${await nameOf(cid)}`, uid);
        sendPushToUser(cid, { title: "Appointment assigned to you", body: `${a.reg_no} · ${fmtApptDate(a.d, a.t)}`, tag: `appt-assign-${id}` });
        return { ok: true };
      }
      default: return { code: 400, message: "Unknown action" };
    }
  }

  router.post("/appointments/bulk", authenticateToken, async (req, res) => {
    try {
      await ensureBoard();
      const action = String(req.body?.action || "");
      if (!["confirm", "no_show", "cancel", "remind", "reassign", "reopen"].includes(action)) return res.status(400).json({ message: "Unknown action" });
      const ids = [...new Set((Array.isArray(req.body?.ids) ? req.body.ids : []).map(toInt).filter(Number.isInteger))].slice(0, 200);
      if (!ids.length) return res.status(400).json({ message: "Select at least one appointment" });
      const uid = currentUserId(req);
      let done = 0; const failed = [];
      for (const id of ids) {
        const r = await applyAction(req, uid, id, action, req.body);
        if (r.ok) done += 1; else failed.push({ id, appointmentNo: apptNo(id), message: r.message });
      }
      return res.json({ done, failed });
    } catch (e) { console.error("Error in the bulk action:", e); return res.status(500).json({ message: "Server error" }); }
  });

  router.post("/appointments/:id/action", authenticateToken, async (req, res) => {
    const id = toInt(req.params.id);
    if (!Number.isInteger(id)) return res.status(400).json({ message: "Invalid appointment" });
    try {
      await ensureBoard();
      const r = await applyAction(req, currentUserId(req), id, String(req.body?.action || ""), req.body);
      return r.ok ? res.json({ message: "Done", ...r }) : res.status(r.code || 400).json({ message: r.message });
    } catch (e) { console.error("Error in the appointment action:", e); return res.status(500).json({ message: "Server error" }); }
  });

  /* ---------------------------------------------------------------- edit / reschedule */
  router.patch("/appointments/:id", authenticateToken, async (req, res) => {
    const id = toInt(req.params.id), uid = currentUserId(req), b = req.body || {};
    if (!Number.isInteger(id)) return res.status(400).json({ message: "Invalid appointment" });
    try {
      await ensureBoard();
      const a = (await pool.query("SELECT *, appointment_date::text AS d, left(appointment_time::text, 5) AS t FROM job_appointment WHERE id = $1", [id])).rows[0];
      if (!a) return res.status(404).json({ message: "Appointment not found" });
      if (!(await canOpenAppointment(req, a))) return res.status(403).json({ message: "This appointment belongs to another consultant" });
      if (a.status !== "PENDING") return res.status(409).json({ message: STATE_MSG[a.status] || "Only a waiting appointment can be changed" });

      const date = b.date !== undefined ? String(b.date) : a.d, time = b.time !== undefined ? String(b.time) : (a.t || "");
      if (!isDate(date)) return res.status(400).json({ message: "Select the appointment date" });
      if (!isTime(time)) return res.status(400).json({ message: `Select a time between ${OPEN_TIME} and ${CLOSE_TIME}` });
      const moved = date !== a.d || time !== (a.t || "");
      if (moved) {
        const now = await dbNow();
        if (date < now.d) return res.status(400).json({ message: "The appointment date cannot be in the past" });
        if (date === now.d && time <= now.t) return res.status(400).json({ message: "That time has already passed today. Choose a later time" });
      }
      let departmentId = a.department_id;
      if (b.departmentId !== undefined) {
        departmentId = clean(b.departmentId) === null ? null : toInt(b.departmentId);
        if (departmentId !== null && (!Number.isInteger(departmentId) || !(await pool.query("SELECT 1 FROM department WHERE id = $1 AND is_active", [departmentId])).rowCount)) return res.status(400).json({ message: "Invalid department" });
      }
      let consultantId = a.consultant_id;
      if (b.consultantId !== undefined) {
        consultantId = toInt(b.consultantId);
        if (!Number.isInteger(consultantId) || !(await pool.query("SELECT 1 FROM admin_user WHERE id = $1 AND role_id = 2 AND lower(status) = 'active'", [consultantId])).rowCount) return res.status(400).json({ message: "Invalid consultant" });
      }
      // full slot: the client confirms with force = true
      if ((moved || departmentId !== a.department_id) && b.force !== true) {
        const s = await slotInfo({ date, time, departmentId, excludeId: id });
        if (s.full) return res.status(409).json({ code: "CAPACITY", message: `This hour is full (${s.count} of ${s.capacity} booked)`, count: s.count, capacity: s.capacity });
      }
      const salesOfficer = b.salesOfficer !== undefined ? (clean(b.salesOfficer)?.slice(0, 100) || null) : a.sales_officer;
      const matter = b.matter !== undefined ? (clean(b.matter)?.slice(0, 1000) || null) : a.matter;
      const notes = b.notes !== undefined ? (clean(b.notes)?.slice(0, 1000) || null) : a.notes;

      const ch = [];
      if (date !== a.d) ch.push(`Date ${fmtApptDate(a.d, null)} → ${fmtApptDate(date, null)}`);
      if (time !== (a.t || "")) ch.push(`Time ${a.t || "-"} → ${time}`);
      if (departmentId !== a.department_id) ch.push(`Department ${await deptNameOf(a.department_id)} → ${await deptNameOf(departmentId)}`);
      if (consultantId !== a.consultant_id) ch.push(`Consultant ${await nameOf(a.consultant_id)} → ${await nameOf(consultantId)}`);
      if ((salesOfficer || "") !== (a.sales_officer || "")) ch.push("Sales officer changed");
      if ((matter || "") !== (a.matter || "")) ch.push("Customer matter changed");
      if ((notes || "") !== (a.notes || "")) ch.push("Notes changed");
      if (!ch.length) return res.json({ message: "Nothing changed", appointment: { id } });

      await pool.query(
        `UPDATE job_appointment SET appointment_date = $2::date, appointment_time = $3::time, department_id = $4::int, consultant_id = $5::int, sales_officer = $6, matter = $7, notes = $8,
                reschedule_count = reschedule_count + $9::int,
                reminder_day_at = CASE WHEN $9::int = 1 THEN NULL ELSE reminder_day_at END, reminder_2h_at = CASE WHEN $9::int = 1 THEN NULL ELSE reminder_2h_at END,
                updated_at = CURRENT_TIMESTAMP WHERE id = $1`,
        [id, date, time, departmentId, consultantId, salesOfficer, matter, notes, moved ? 1 : 0]);
      await logAppt(id, moved ? "RESCHEDULED" : "EDITED", ch.join("; "), uid);
      if (consultantId !== a.consultant_id) sendPushToUser(consultantId, { title: "Appointment assigned to you", body: `${a.reg_no} · ${fmtApptDate(date, time)}`, tag: `appt-assign-${id}` });
      else if (moved && consultantId) sendPushToUser(consultantId, { title: "Appointment rescheduled", body: `${a.reg_no} · ${fmtApptDate(date, time)}`, tag: `appt-move-${id}` });
      let sms = null;
      if (moved && b.notify === true) { sms = await smsTo(a.customer_id, rescheduleText(a.reg_no, date, time), "appointmentMoved"); if (sms.sent) await logAppt(id, "SMS_SENT", "The customer was told about the new time", uid); }
      return res.json({ message: "Appointment updated", sms });
    } catch (e) { console.error("Error updating the appointment:", e); return res.status(500).json({ message: "Server error" }); }
  });

  /* ---------------------------------------------------------------- automatic reminders (off until an administrator switches them on in the dashboard) */
  let autoBusy = false;
  async function runAutoReminders() {
    if (autoBusy) return;
    autoBusy = true;
    try {
      await ensureBoard();
      if (!(await getSettings()).autoRemind) return;
      const rows = (await pool.query(
        `SELECT a.id, a.customer_id, a.reg_no, a.appointment_date::text AS appointment_date, left(a.appointment_time::text, 5) AS appointment_time,
                (a.reminder_day_at IS NULL) AS need_day, (a.reminder_2h_at IS NULL) AS need_2h,
                EXTRACT(EPOCH FROM ((a.appointment_date + a.appointment_time) - now())) / 3600.0 AS hrs
           FROM job_appointment a
          WHERE a.status = 'PENDING' AND a.appointment_time IS NOT NULL
            AND (a.appointment_date + a.appointment_time) > now() AND (a.appointment_date + a.appointment_time) <= now() + interval '24 hours'
          ORDER BY a.id LIMIT 100`)).rows;
      for (const r of rows) {
        const kind = r.hrs <= 2 && r.need_2h ? "reminder_2h_at" : r.hrs > 12 && r.need_day ? "reminder_day_at" : null;
        if (!kind) continue;
        const out = await smsTo(r.customer_id, reminderText(r), "appointmentReminder");
        if (!out.sent) { console.error("auto reminder not sent:", r.id, out.error); continue; }
        await pool.query(`UPDATE job_appointment SET ${kind} = CURRENT_TIMESTAMP WHERE id = $1`, [r.id]);
        await logAppt(r.id, "AUTO_REMINDER", kind === "reminder_2h_at" ? "Automatic SMS reminder (2 hours before)" : "Automatic SMS reminder (1 day before)", null);
      }
    } catch (e) { console.error("auto reminders:", e.message); } finally { autoBusy = false; }
  }
  const startAutoReminders = () => { const t = setInterval(runAutoReminders, 5 * 60 * 1000); t.unref?.(); return t; };

  router.logAppt = logAppt;
  router.runAutoReminders = runAutoReminders;
  router.startAutoReminders = startAutoReminders;
  return router;
};