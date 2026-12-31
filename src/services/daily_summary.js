// Daily summary SMS to the owner, every day at 8:00 PM (Sri Lanka time):  today's sale, money received, vehicle count.
// Put this file in  BACKEND/src/services/  and start it ONCE in the server file:   require("./services/daily_summary").start();
// Settings live in app_setting (group 'daily_sms'):  phone = "0771234567" (several numbers: "0771234567,0712345678"),  enabled = true/false,  time = "20:00".
// Send one right now to test:   node src/services/daily_summary.js --now      (add --dry to only print the text)
const pool = require("../config/db");

const TZ = "Asia/Colombo";
const GROUP = "daily_sms";
const todayColombo = () => new Date().toLocaleDateString("en-CA", { timeZone: TZ });                         // YYYY-MM-DD
const nowHM = () => new Date().toLocaleTimeString("en-GB", { timeZone: TZ, hour: "2-digit", minute: "2-digit", hour12: false });   // HH:MM
const money = (v) => `Rs. ${Math.round(Number(v) || 0).toLocaleString("en-US")}`;
const longDate = (iso) => new Date(`${iso}T00:00:00Z`).toLocaleDateString("en-GB", { day: "numeric", month: "short", year: "numeric", timeZone: "UTC" });

async function getSettings() {
  const r = await pool.query("SELECT key, value FROM app_setting WHERE group_key = $1", [GROUP]);
  const s = Object.fromEntries(r.rows.map((x) => [x.key, x.value]));
  const phones = String(s.phone || "").split(/[,;\s]+/).filter(Boolean);
  return { phones, enabled: s.enabled !== false && s.enabled !== "false", time: /^\d{2}:\d{2}$/.test(String(s.time || "")) ? s.time : "20:00", lastSent: s.lastSent || null };
}

// the three numbers of one Sri Lanka day. They are the same numbers as the Home dashboard:
//   sale     = invoices made that day (cancelled ones are not counted)
//   received = payments of that day that really brought money in (CREDIT is not money received; voided payments are not counted)
//   vehicles = different vehicles that came in that day (jobs opened that day, cancelled jobs not counted)
async function summaryOf(day) {
  const [sale, received, veh] = await Promise.all([
    pool.query(`SELECT COALESCE(SUM(i.total), 0)::float AS v, COUNT(*)::int AS n FROM invoice i WHERE i.status <> 'CANCELLED' AND (i.created_at AT TIME ZONE '${TZ}')::date = $1::date`, [day]),
    pool.query(`SELECT COALESCE(SUM(p.amount), 0)::float AS v FROM invoice_payment p JOIN invoice i ON i.id = p.invoice_id
                 WHERE p.voided_at IS NULL AND UPPER(COALESCE(p.method, '')) <> 'CREDIT' AND i.status <> 'CANCELLED' AND p.paid_at = $1::date`, [day]),
    pool.query(`SELECT COUNT(DISTINCT COALESCE(NULLIF(btrim(upper(j.reg_no)), ''), 'JOB' || j.id))::int AS n FROM job j
                 WHERE j.status <> 'CANCELLED' AND ((j.created_at AT TIME ZONE current_setting('TimeZone')) AT TIME ZONE '${TZ}')::date = $1::date`, [day]),
  ]);
  return { day, sale: sale.rows[0].v, invoices: sale.rows[0].n, received: received.rows[0].v, vehicles: veh.rows[0].n };
}
const textOf = (s, company) => `${company}\nDaily summary ${longDate(s.day)}\nToday's sale: ${money(s.sale)}\nMoney received: ${money(s.received)}\nVehicles: ${s.vehicles}`;

function smsService() { return require("./sms.service"); }

async function sendNow({ dry = false } = {}) {
  const set = await getSettings();
  const sms = smsService();
  const company = (await sms.getSmsSettings?.().catch(() => null))?.companyName || "KARUNARATHNE AUTO ZONE";
  const s = await summaryOf(todayColombo());
  const text = textOf(s, company);
  if (dry) return { text, summary: s, results: [] };
  if (!set.phones.length) return { text, summary: s, results: [], error: "No phone number is set (app_setting daily_sms / phone)" };
  const results = [];
  for (const p of set.phones) {
    try { const out = await sms.sendSms(p, text, { kind: "daily_summary" }); results.push({ phone: p, sent: !!out?.sent, error: out?.error || null }); }
    catch (e) { results.push({ phone: p, sent: false, error: e.message }); }
  }
  return { text, summary: s, results };
}

let busy = false;
async function tick() {
  if (busy) return; busy = true;
  try {
    const set = await getSettings();
    if (!set.enabled || !set.phones.length) return;
    const today = todayColombo(), hm = nowHM();
    if (hm < set.time || hm > "23:45" || set.lastSent === today) return;          // only between the send time and 11:45 PM, once a day
    // claim today (so a restart or a second process cannot send it twice); if the claim fails somebody else already sent it
    const claim = await pool.query(
      `INSERT INTO app_setting (group_key, key, value) VALUES ($1, 'lastSent', to_jsonb($2::text))
       ON CONFLICT (group_key, key) DO UPDATE SET value = to_jsonb($2::text), updated_at = now() WHERE app_setting.value <> to_jsonb($2::text) RETURNING 1`, [GROUP, today]);
    if (!claim.rowCount) return;
    const out = await sendNow();
    console.log("daily summary sms:", JSON.stringify(out.results), out.error || "");
    if (!out.results.some((r) => r.sent)) {                                        // nothing could be sent: allow another try in the next minutes
      await pool.query("UPDATE app_setting SET value = to_jsonb(''::text) WHERE group_key = $1 AND key = 'lastSent'", [GROUP]);
    }
  } catch (e) { console.error("daily summary sms:", e.message); }
  finally { busy = false; }
}

let timer = null;
function start() { if (timer) return; timer = setInterval(tick, 60 * 1000); timer.unref?.(); setTimeout(tick, 15 * 1000).unref?.(); console.log("daily summary sms: scheduler started"); }

module.exports = { start, sendNow, summaryOf };

if (require.main === module) {
  const dry = process.argv.includes("--dry");
  (process.argv.includes("--now") || dry ? sendNow({ dry }) : Promise.resolve({ text: "use --now or --now --dry" }))
    .then((o) => { console.log(o.text); console.log(JSON.stringify(o.results || [])); process.exit(0); })
    .catch((e) => { console.error(e); process.exit(1); });
}