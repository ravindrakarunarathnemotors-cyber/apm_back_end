const express = require("express");
const authenticateToken = require("../middleware/authMiddleware");
const pool = require("../config/db");
const { formatPhoneNumber, getBrandingSetting, insertAdminlogs } = require("../models/userModels")
const bcrypt = require("bcrypt");
const dayjs = require('dayjs');
const utc = require('dayjs/plugin/utc');
const timezone = require('dayjs/plugin/timezone');
const { customhookInvoice, sendProvisioningEmailPostmark, customhookQuotation } = require("../models/smstempmodels");
const { Client } = require('ssh2');
const CryptoJS = require('crypto-js');
const axios = require('axios');
const jwt = require("jsonwebtoken");
const multer = require("multer");
const fs = require("fs");
const path = require("path");

const S3Service = require('./s3Service');

dayjs.extend(utc);
dayjs.extend(timezone);


const router = express.Router();

const DDL = [
  `CREATE SEQUENCE IF NOT EXISTS public.invoice_no_seq START 1`,
  `CREATE SEQUENCE IF NOT EXISTS public.tax_invoice_no_seq START 1`,   // TAX invoices: 26DEC_ASPT_0118 (year, month, ASPT, a running number that never resets)
  `CREATE TABLE IF NOT EXISTS public.invoice_setting (
  id              smallint PRIMARY KEY DEFAULT 1 CHECK (id = 1),
  vat_percent     numeric(5,2) NOT NULL DEFAULT 18,
  vat_default_on  boolean NOT NULL DEFAULT true,       
  vat_reg_no      varchar(60)
)`,
  `INSERT INTO public.invoice_setting (id) VALUES (1) ON CONFLICT (id) DO NOTHING`,
  `ALTER TABLE public.invoice_setting ADD COLUMN IF NOT EXISTS company_address text, ADD COLUMN IF NOT EXISTS company_phone varchar(60), ADD COLUMN IF NOT EXISTS company_email varchar(120)`,
  `CREATE TABLE IF NOT EXISTS public.invoice (
  id              serial PRIMARY KEY,
  invoice_no      varchar(20) NOT NULL UNIQUE,         
  job_id          integer NOT NULL UNIQUE REFERENCES public.job (id) ON DELETE CASCADE,   
  status          varchar(12) NOT NULL DEFAULT 'UNPAID',   
  subtotal        numeric(14,2) NOT NULL DEFAULT 0,
  discount_amount numeric(14,2) NOT NULL DEFAULT 0,
  tax_enabled     boolean NOT NULL DEFAULT false,      
  tax_percent     numeric(5,2) NOT NULL DEFAULT 0,
  tax_amount      numeric(14,2) NOT NULL DEFAULT 0,
  total           numeric(14,2) NOT NULL DEFAULT 0,
  paid_amount     numeric(14,2) NOT NULL DEFAULT 0,
  notes           text,
  created_by      integer REFERENCES public.admin_user (id),
  created_at      timestamptz NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at      timestamptz NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT chk_invoice_status CHECK (status IN ('UNPAID', 'PARTIAL', 'PAID', 'CANCELLED'))
)`,
  `CREATE TABLE IF NOT EXISTS public.invoice_line (
  id          serial PRIMARY KEY,
  invoice_id  integer NOT NULL REFERENCES public.invoice (id) ON DELETE CASCADE,
  source      varchar(10) NOT NULL DEFAULT 'APPROVAL',   
  kind        varchar(10) NOT NULL DEFAULT 'OTHER',      
  description text NOT NULL,
  qty         numeric(10,2) NOT NULL DEFAULT 1,
  unit_price  numeric(14,2) NOT NULL DEFAULT 0,
  amount      numeric(14,2) NOT NULL DEFAULT 0,
  sort_order  integer NOT NULL DEFAULT 0
)`,
  `CREATE INDEX IF NOT EXISTS idx_invoice_line_invoice ON public.invoice_line (invoice_id)`,
  // the lines of the approved estimate that were removed from this invoice (they stay out when the invoice is refreshed from the estimate)
  `CREATE TABLE IF NOT EXISTS public.invoice_line_removed (invoice_id integer NOT NULL REFERENCES public.invoice (id) ON DELETE CASCADE, line_key text NOT NULL, description text, amount numeric(14,2), reason text, removed_by integer, removed_at timestamptz NOT NULL DEFAULT CURRENT_TIMESTAMP, PRIMARY KEY (invoice_id, line_key))`,
  `CREATE TABLE IF NOT EXISTS public.invoice_payment (
  id          serial PRIMARY KEY,
  invoice_id  integer NOT NULL REFERENCES public.invoice (id) ON DELETE CASCADE,
  amount      numeric(14,2) NOT NULL CHECK (amount > 0),
  method      varchar(16) NOT NULL,                       
  reference   varchar(120),                               
  note        text,
  paid_at     date NOT NULL DEFAULT CURRENT_DATE,
  received_by integer REFERENCES public.admin_user (id),
  voided_at   timestamptz,
  voided_by   integer REFERENCES public.admin_user (id),
  created_at  timestamptz NOT NULL DEFAULT CURRENT_TIMESTAMP
)`,
  `CREATE INDEX IF NOT EXISTS idx_invoice_payment_invoice ON public.invoice_payment (invoice_id)`,
  // discount of each item (a percentage or an amount) and the mode of the whole-invoice discount
  `ALTER TABLE public.invoice_line ADD COLUMN IF NOT EXISTS line_key text, ADD COLUMN IF NOT EXISTS disc_mode varchar(7) NOT NULL DEFAULT 'AMOUNT', ADD COLUMN IF NOT EXISTS disc_value numeric(14,2) NOT NULL DEFAULT 0, ADD COLUMN IF NOT EXISTS disc_amount numeric(14,2) NOT NULL DEFAULT 0`,
  `ALTER TABLE public.invoice_payment ADD COLUMN IF NOT EXISTS tendered numeric(14,2)`,   // cash given by the customer (change = tendered - amount)
  // counter sales (an invoice without a job): who bought, the vehicle (optional) and the inventory item of a line
  `ALTER TABLE public.invoice ALTER COLUMN job_id DROP NOT NULL`,
  `ALTER TABLE public.invoice ADD COLUMN IF NOT EXISTS sale_customer_id integer, ADD COLUMN IF NOT EXISTS sale_customer_name text, ADD COLUMN IF NOT EXISTS sale_phone text, ADD COLUMN IF NOT EXISTS sale_reg_no text`,
  `ALTER TABLE public.invoice ADD COLUMN IF NOT EXISTS public_token text`,
  `CREATE EXTENSION IF NOT EXISTS pg_trgm`,
  `CREATE INDEX IF NOT EXISTS customer_name_trgm_idx ON public.customer USING gin (customer_name gin_trgm_ops)`,
  `CREATE INDEX IF NOT EXISTS customer_contact_trgm_idx ON public.customer USING gin (contact_number gin_trgm_ops)`,
  `CREATE INDEX IF NOT EXISTS customer_vehicle_reg_trgm_idx ON public.customer_vehicle USING gin ((regexp_replace(lower(reg_no), '[\\s-]', '', 'g')) gin_trgm_ops)`,
  `CREATE INDEX IF NOT EXISTS customer_vehicle_customer_idx ON public.customer_vehicle (customer_id)`,
  `CREATE INDEX IF NOT EXISTS spare_part_name_trgm_idx ON public.spare_part USING gin (name gin_trgm_ops)`,
  `CREATE INDEX IF NOT EXISTS spare_part_partno_trgm_idx ON public.spare_part USING gin (part_no gin_trgm_ops)`,
  `CREATE INDEX IF NOT EXISTS spare_part_brand_trgm_idx ON public.spare_part USING gin (brand gin_trgm_ops)`,
  `CREATE INDEX IF NOT EXISTS stock_balance_part_idx ON public.stock_balance (part_id)`,
  `ALTER TABLE public.invoice_payment ADD COLUMN IF NOT EXISTS due_date date`,
  `CREATE UNIQUE INDEX IF NOT EXISTS invoice_public_token_uq ON public.invoice (public_token) WHERE public_token IS NOT NULL`,
  `ALTER TABLE public.invoice_line ADD COLUMN IF NOT EXISTS part_id integer, ADD COLUMN IF NOT EXISTS stock_loc integer`,
  `ALTER TABLE public.invoice_line ADD COLUMN IF NOT EXISTS is_manual boolean NOT NULL DEFAULT false`,
  `ALTER TABLE public.invoice_line ADD COLUMN IF NOT EXISTS added_from_job integer`,   // the job (department) whose window added a manual line, when it is not the main job of the invoice
  `ALTER TABLE IF EXISTS public.job_spare_part ADD COLUMN IF NOT EXISTS added_from_job integer`,   // the job (department) whose Extra Job Scope window ordered the item (the item itself belongs to the main job)
  `ALTER TABLE IF EXISTS public.job_spare_quote ADD COLUMN IF NOT EXISTS added_from_job integer`,
  `ALTER TABLE IF EXISTS public.job_spare_quote ADD COLUMN IF NOT EXISTS from_invoice boolean NOT NULL DEFAULT false, ADD COLUMN IF NOT EXISTS qty integer NOT NULL DEFAULT 1`,   // a third party item requested in the Extra Job Scope window: priced by Inventory, charged on the invoice only
  `CREATE TABLE IF NOT EXISTS public.extra_item_approval (id serial PRIMARY KEY, job_id integer NOT NULL, from_job integer, part_id integer NOT NULL, name text NOT NULL, brand text, qty numeric(14,2) NOT NULL, unit_price numeric(14,2), created_by integer, created_at timestamptz NOT NULL DEFAULT now())`,   // inventory items typed in the Extra Job Scope window of a department that needs the customer's approval first: Inventory is asked only when the item is approved
  `ALTER TABLE public.extra_item_approval ALTER COLUMN part_id DROP NOT NULL, ADD COLUMN IF NOT EXISTS kind varchar(10) NOT NULL DEFAULT 'PART', ADD COLUMN IF NOT EXISTS description text`,   // repairs / other items wait for the approval too (part_id empty)
  `CREATE INDEX IF NOT EXISTS extra_item_approval_job_idx ON public.extra_item_approval (job_id)`,
  `ALTER TABLE public.invoice_line ADD COLUMN IF NOT EXISTS extra_work boolean NOT NULL DEFAULT false`,
  `ALTER TABLE public.invoice_line ADD COLUMN IF NOT EXISTS base_unit numeric(14,2), ADD COLUMN IF NOT EXISTS own_markup numeric(7,2)`,   // an Extra Job Scope repair: its price BEFORE the margin, and the item's own margin % (empty = the job's repair %)   // a repair / other item added in the Extra Job Scope window: the Bay board lists it
  `CREATE TABLE IF NOT EXISTS public.extra_parts_pending (job_id integer PRIMARY KEY, items jsonb NOT NULL DEFAULT '[]'::jsonb, updated_at timestamptz NOT NULL DEFAULT now())`,   // spare part changes of the Extra Job Scope window that Inventory has not been told about yet
  `ALTER TABLE IF EXISTS public.job_spare_part ADD COLUMN IF NOT EXISTS from_invoice boolean NOT NULL DEFAULT false`,   // an inventory item added in the Extra Job Scope window: not part of the Customer Approval estimate
  `ALTER TABLE public.job_repair_item ADD COLUMN IF NOT EXISTS invoice_removed boolean NOT NULL DEFAULT false`,   // a repair line removed in the Extra Job Scope / invoice window: the Bay board does not show it
  `ALTER TABLE public.invoice_line ADD COLUMN IF NOT EXISTS spare_key varchar(60)`,   // which job spare part line this item is (P<id> = job_spare_part, E<scope>:<item> = Extra Job Scope): shows whether Inventory issued it   // the item was typed in by hand (repair item / spare part not from the lists)
  `ALTER TABLE public.invoice ADD COLUMN IF NOT EXISTS disc_mode varchar(7) NOT NULL DEFAULT 'AMOUNT', ADD COLUMN IF NOT EXISTS disc_value numeric(14,2) NOT NULL DEFAULT 0`,
  `ALTER TABLE public.invoice ADD COLUMN IF NOT EXISTS tax_buyer_tin varchar(40), ADD COLUMN IF NOT EXISTS tax_buyer_name text, ADD COLUMN IF NOT EXISTS tax_buyer_address text, ADD COLUMN IF NOT EXISTS tax_buyer_tel varchar(40), ADD COLUMN IF NOT EXISTS tax_odo varchar(30), ADD COLUMN IF NOT EXISTS tax_place text`,
  `ALTER TABLE public.invoice ADD COLUMN IF NOT EXISTS tax_inclusive boolean NOT NULL DEFAULT false`,   // VAT is INCLUDED in the prices: the total is not increased, the VAT is taken out of it (Settings > Tax & invoice: Prices include VAT)
  `ALTER TABLE public.invoice ADD COLUMN IF NOT EXISTS tax_no_kept varchar(20), ADD COLUMN IF NOT EXISTS plain_no_kept varchar(20)`,   // the numbers of both series an invoice has already used: switching VAT on / off again gives the same number back (no new number every time)   // the purchaser / supply details printed on the TAX invoice
  `CREATE TABLE IF NOT EXISTS public.customer_tax_profile (customer_id integer PRIMARY KEY, tin varchar(40), address text, updated_at timestamptz NOT NULL DEFAULT CURRENT_TIMESTAMP)`,   // the TIN and address of a customer, used again on the next tax invoice
  `ALTER TABLE public.invoice ADD COLUMN IF NOT EXISTS cancelled_job_id integer`,      // the inspection-fee invoice of a cancelled job
  // a cancelled job keeps its record: why, the inspection fee that was charged (if any), who and when
  `CREATE TABLE IF NOT EXISTS public.job_consultant_change (id serial PRIMARY KEY, job_id integer NOT NULL, from_consultant integer, to_consultant integer NOT NULL, changed_by integer, changed_at timestamptz NOT NULL DEFAULT CURRENT_TIMESTAMP)`,   // who changed the consultant of a job, when
  `CREATE TABLE IF NOT EXISTS public.job_cancellation (
  id             serial PRIMARY KEY,
  job_id         integer NOT NULL UNIQUE,
  reason         text NOT NULL,
  inspection_fee numeric(14,2) NOT NULL DEFAULT 0,
  stage_no       integer,
  cancelled_by   integer,
  cancelled_at   timestamptz NOT NULL DEFAULT now()
)`,
  `ALTER TABLE public.job_cancellation ADD COLUMN IF NOT EXISTS fee_invoice_id integer`,
  `CREATE TABLE IF NOT EXISTS public.job_remove_log (
  id             serial PRIMARY KEY,
  job_id         integer NOT NULL,
  job_no         varchar(30),
  reg_no         varchar(30),
  customer_name  text,
  job_status     varchar(20),
  stage_no       integer,
  invoice_no     varchar(60),
  reason         text NOT NULL,
  removed_by     integer,
  removed_at     timestamptz NOT NULL DEFAULT now()
)`,   // one row for every job removed with "Remove job" (the job itself is deleted from the database)
  // "job completed -> invoice ready" notification is sent once per job
  `CREATE TABLE IF NOT EXISTS public.job_invoice_notice (job_id integer PRIMARY KEY, notified_at timestamptz NOT NULL DEFAULT now())`,
  // "payment complete -> hand the vehicle over" notification to the job's consultant is sent once per invoice
  `CREATE TABLE IF NOT EXISTS public.invoice_paid_notice (invoice_id integer PRIMARY KEY, notified_at timestamptz NOT NULL DEFAULT now())`,
  // the invoice screens read these by invoice / job on every open
  `CREATE INDEX IF NOT EXISTS invoice_line_invoice_idx ON public.invoice_line (invoice_id)`,
  `CREATE INDEX IF NOT EXISTS invoice_payment_invoice_idx ON public.invoice_payment (invoice_id)`,
  `CREATE INDEX IF NOT EXISTS invoice_created_idx ON public.invoice (created_at DESC)`,
  // sales returns / exchanges (counter sales). The invoice keeps its original lines; the total of the invoice = gross_total - returned_amount,
  // the paid amount = payments - refunded_amount (money given back, or moved to the exchange invoice)
  `ALTER TABLE public.invoice ADD COLUMN IF NOT EXISTS gross_total numeric(14,2) NOT NULL DEFAULT 0, ADD COLUMN IF NOT EXISTS returned_amount numeric(14,2) NOT NULL DEFAULT 0, ADD COLUMN IF NOT EXISTS refunded_amount numeric(14,2) NOT NULL DEFAULT 0`,
  `UPDATE public.invoice SET gross_total = total + returned_amount WHERE gross_total = 0 AND total > 0`,   // invoices made before returns existed
  `CREATE SEQUENCE IF NOT EXISTS public.sales_return_no_seq`,
  // who changed what on an invoice (Invoice window > History)
  `CREATE TABLE IF NOT EXISTS public.invoice_audit (
  id         bigserial PRIMARY KEY,
  invoice_id integer NOT NULL,
  at         timestamptz NOT NULL DEFAULT now(),
  user_id    integer,
  action     varchar(24) NOT NULL,
  summary    text NOT NULL,
  details    jsonb
)`,
  `CREATE INDEX IF NOT EXISTS invoice_audit_invoice_idx ON public.invoice_audit (invoice_id, at DESC)`,
  // Finance > Cheque Register (cheque.routes.js): one row per cheque a customer paid with, and its history. Created here too, so the invoice queries never meet a missing table.
  `CREATE TABLE IF NOT EXISTS public.cheque (
  id                 serial PRIMARY KEY,
  payment_id         integer NOT NULL UNIQUE,
  invoice_id         integer NOT NULL,
  cheque_no          varchar(40) NOT NULL,
  bank_name          varchar(80) NOT NULL,
  cheque_date        date NOT NULL,
  amount             numeric(14,2) NOT NULL,
  drawer_name        varchar(120),
  status             varchar(12) NOT NULL DEFAULT 'PENDING',
  received_at        date NOT NULL DEFAULT CURRENT_DATE,
  deposit_account_id integer,
  deposited_at       date,
  cleared_at         date,
  returned_at        date,
  return_reason      varchar(200),
  return_fee         numeric(14,2),
  note               text,
  created_by         integer,
  created_at         timestamptz NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at         timestamptz NOT NULL DEFAULT CURRENT_TIMESTAMP
)`,
  `CREATE INDEX IF NOT EXISTS cheque_status_idx ON public.cheque (status, cheque_date)`,
  `CREATE INDEX IF NOT EXISTS cheque_invoice_idx ON public.cheque (invoice_id)`,
  `CREATE TABLE IF NOT EXISTS public.cheque_event (
  id        bigserial PRIMARY KEY,
  cheque_id integer NOT NULL,
  at        timestamptz NOT NULL DEFAULT now(),
  user_id   integer,
  status    varchar(12) NOT NULL,
  note      text
)`,
  `CREATE INDEX IF NOT EXISTS cheque_event_idx ON public.cheque_event (cheque_id, at)`,
  // the end-of-day cash count (Sales Report > Day close). A closed day keeps the figures of that moment; "reopen" keeps the old record.
  `CREATE TABLE IF NOT EXISTS public.day_close (
  id            serial PRIMARY KEY,
  close_date    date NOT NULL,
  opening_cash  numeric(14,2) NOT NULL DEFAULT 0,
  cash_received numeric(14,2) NOT NULL DEFAULT 0,
  cash_refunded numeric(14,2) NOT NULL DEFAULT 0,
  expected_cash numeric(14,2) NOT NULL DEFAULT 0,
  counted_cash  numeric(14,2) NOT NULL DEFAULT 0,
  difference    numeric(14,2) NOT NULL DEFAULT 0,
  note          text,
  snapshot      jsonb,
  is_active     boolean NOT NULL DEFAULT true,
  closed_by     integer,
  closed_at     timestamptz NOT NULL DEFAULT now(),
  reopened_by   integer,
  reopened_at   timestamptz,
  reopen_reason text
)`,
  `CREATE UNIQUE INDEX IF NOT EXISTS day_close_active_uq ON public.day_close (close_date) WHERE is_active`,
  // cash taken out of the drawer at the end of the day (banked / given to the owner): not "short". Expected = opening + cash received - cash given back - cash moved out
  `ALTER TABLE public.day_close ADD COLUMN IF NOT EXISTS cash_moved numeric(14,2) NOT NULL DEFAULT 0, ADD COLUMN IF NOT EXISTS moved_to text, ADD COLUMN IF NOT EXISTS moved_account_id integer, ADD COLUMN IF NOT EXISTS moved_split jsonb`,
  `CREATE TABLE IF NOT EXISTS public.sales_return (
  id                  serial PRIMARY KEY,
  return_no           varchar(20) NOT NULL UNIQUE,
  invoice_id          integer NOT NULL REFERENCES public.invoice (id) ON DELETE CASCADE,
  kind                varchar(8) NOT NULL DEFAULT 'RETURN',
  reason              varchar(40) NOT NULL,
  note                text,
  total_value         numeric(14,2) NOT NULL DEFAULT 0,
  refund_amount       numeric(14,2) NOT NULL DEFAULT 0,
  refund_method       varchar(16),
  transfer_amount     numeric(14,2) NOT NULL DEFAULT 0,
  exchange_invoice_id integer,
  late_override       boolean NOT NULL DEFAULT false,
  created_by          integer,
  created_at          timestamptz NOT NULL DEFAULT now()
)`,
  `CREATE INDEX IF NOT EXISTS sales_return_invoice_idx ON public.sales_return (invoice_id)`,
  `CREATE TABLE IF NOT EXISTS public.sales_return_line (
  id              serial PRIMARY KEY,
  return_id       integer NOT NULL REFERENCES public.sales_return (id) ON DELETE CASCADE,
  invoice_line_id integer NOT NULL,
  part_id         integer,
  description     text NOT NULL,
  qty             numeric(10,2) NOT NULL,
  amount          numeric(14,2) NOT NULL DEFAULT 0,
  restock         boolean NOT NULL DEFAULT false
)`,
  `CREATE INDEX IF NOT EXISTS sales_return_line_line_idx ON public.sales_return_line (invoice_line_id)`,
  `CREATE INDEX IF NOT EXISTS sales_return_line_return_idx ON public.sales_return_line (return_id)`,
];
 
// the tables are created by the server itself (create_invoice.sql has the same statements)
(async () => {
  try { await new Promise((r) => setTimeout(r, 4000)); const ids = (await pool.query("SELECT DISTINCT invoice_id AS id FROM invoice_payment WHERE method = 'CREDIT' AND voided_at IS NULL")).rows; for (const x of ids) await recalc(pool, x.id); } catch (e) { console.error("credit recalc:", e.message); }
})();
// "ALTER TABLE ... ADD COLUMN IF NOT EXISTS" needs an exclusive lock on the table even when the column is there. If a request is in the middle of a transaction on that table,
// the ALTER waits and every other query on the table queues behind it (the invoice window never loads). So each statement waits for the lock only 3 s and is tried again later.
(async () => {
  const todo = [...DDL];
  for (let round = 1; round <= 5 && todo.length; round += 1) {
    const c = await pool.connect();
    try {
      await c.query("SET lock_timeout = '3s'");
      for (let i = 0; i < todo.length;) {
        try { await c.query(todo[i]); todo.splice(i, 1); }
        catch (e) { if (e.code === "55P03") { i += 1; } else { console.error("invoice setup:", e.code, e.message); todo.splice(i, 1); } }   // 55P03 = lock timeout: try again in the next round
      }
    } finally { try { await c.query("RESET lock_timeout"); } catch (_) { /* ignore */ } c.release(); }
    if (todo.length) await new Promise((r) => setTimeout(r, 5000 * round));
  }
  if (todo.length) console.error("invoice setup: could not apply", todo.length, "statement(s) (table busy). Restart the backend when no invoice is open.");
})();
 
// the file names of the routes differ between projects: the first one that exists is used (put the real file name first if it is another one)
function loadSibling(names) {
  let last;
  for (const n of names) {
    try { return require(`./${n}`); } catch (e) { if (e.code !== "MODULE_NOT_FOUND" || !String(e.message).includes(`./${n}`)) throw e; last = e; }
  }
  throw last;
}
 
const METHODS = ["CASH", "CARD", "BANK_TRANSFER", "CHEQUE", "ONLINE", "MOBILE_WALLET", "CREDIT"];
 
// Settings > Tax & invoice (app_setting group "invoice"); the old invoice_setting row is the fallback for VAT %, VAT default and the VAT reg. no
const INV_DEFAULTS = {
  vatDefaultOn: true, vatInclusive: false, vatPercent: 18, vatRegNo: "", prefix: "INV-", digits: 5, methods: METHODS, maxDiscountPercent: 100,
  taxPattern: "{YY}{MON}_ASPT_", taxDigits: 4,   // the TAX invoice number: the pattern ({YY} {YYYY} {MON} {MM} = year / month of the invoice) + a running number of taxDigits digits
  supplierTin: "9990000", supplierName: "A S P Trust Investment (Pvt) Ltd", supplierAddress: "No 188/1/A ,Edithland , Wilimbula , Henegama.", supplierReg: "PV 123959", supplierTel: "+94778710500",   // the supplier on the TAX invoice (Settings > Tax & invoice)
  showBank: false, bankName: "", bankAccountName: "", bankAccountNo: "", bankBranch: "", footerNote: "", terms: [],
};
async function invoiceSettings(db = pool) {
  const out = { ...INV_DEFAULTS };
  try {
    const old = (await db.query("SELECT vat_percent::float AS p, vat_default_on AS d, vat_reg_no AS r FROM invoice_setting WHERE id = 1").catch(() => ({ rows: [] }))).rows[0];
    if (old) { out.vatPercent = old.p; out.vatDefaultOn = old.d; out.vatRegNo = old.r || ""; }
    const r = await db.query("SELECT key, value FROM app_setting WHERE group_key = 'invoice'");
    for (const x of r.rows) if (x.key in INV_DEFAULTS) out[x.key] = x.value;
  } catch (_) { /* the settings table does not exist yet: defaults */ }
  out.methods = (Array.isArray(out.methods) ? out.methods : METHODS).filter((m) => METHODS.includes(m));
  if (!out.methods.length) out.methods = METHODS;
  return out;
}
const r2 = (n) => Math.round((Number(n) || 0) * 100) / 100;
const currentUserId = (req) => {
  const n = Number(req.user?.user_id ?? req.user?.id);
  return Number.isInteger(n) ? n : null;
};
const cleanSig = (v) => (typeof v === "string" && /^data:image\/png;base64,[A-Za-z0-9+/=]+$/.test(v) && v.length <= 300000 ? v : null);
const clean = (v) => {
  if (v === undefined || v === null) return null;
  const s = String(v).trim();
  return s === "" ? null : s;
};
const toInt = (v) => {
  const n = Number(String(v ?? "").trim());
  return Number.isInteger(n) ? n : NaN;
};
const money = (v, max = 999999999) => {
  const n = Number(v);
  return Number.isFinite(n) && n >= 0 && n <= max ? r2(n) : NaN;
};
 
// the job whose invoice it is: a transferred (Wash / Detail) job uses the invoice of the job it came from
// "s12" = the counter-sale invoice with id 12 (no job); a number = a job
// the job whose window (department) the request came from: kept on what it adds, because the item itself is saved on the MAIN job of the invoice
const addedFromJob = (req, root) => { const r = parseRef(req.params.id); return r && r.job && r.job !== root ? r.job : null; };
const parseRef = (v) => { const m = /^s(\d+)$/.exec(String(v || "")); if (m) return { sale: Number(m[1]) }; const n = toInt(v); return Number.isInteger(n) ? { job: n } : null; };
const saleErr = (status, message) => Object.assign(new Error(message), { status, expose: true });
// ---- permissions: the permission rows of admin_uimenudata (perm_key) that a role has ticked (admin_role.privileges holds their ids).
// A permission whose row does not exist yet (permissions_invoice.sql not run) allows everybody, so nothing stops working before the setup.
const PERMS = { return: "invoice.return", discount: "invoice.discount", edit: "invoice.edit", voidPayment: "invoice.void_payment", reopen: "dayclose.reopen", discountOver: "invoice.discount_over_limit", removeEstimate: "invoice.remove_estimate_item", cancelJob: "job.cancel", changeConsultant: "job.change_consultant", removeJob: "job.remove" };
async function permsOf(req) {
  const out = {}; for (const k of Object.keys(PERMS)) out[k] = k !== "discountOver" && k !== "removeEstimate" && k !== "removeJob";   // discountOver and removeEstimate are OFF until they are given (the max discount % keeps working)
  try {
    const r = await pool.query(
      `SELECT m.perm_key AS k, EXISTS (SELECT 1 FROM admin_user u JOIN admin_role r ON r.id = u.role_id WHERE u.id = $1 AND COALESCE(r.status, 'active') = 'active' AND m.id::text = ANY (r.privileges::text[])) AS ok
         FROM admin_uimenudata m WHERE m.perm_key = ANY ($2::text[])`, [currentUserId(req), Object.values(PERMS)]);
    for (const [name, key] of Object.entries(PERMS)) { const row = r.rows.find((x) => x.k === key); if (row) out[name] = row.ok; }
  } catch (e) { console.error("permissions:", e.code, e.message); }
  return out;
}
const denied = async (req, name, what) => ((await permsOf(req))[name] ? null : { error: `You do not have permission to ${what}`, status: 403 });
// ---- audit log: one row per change (written inside the same transaction; a problem with the log never stops the change itself)
async function audit(db, invoiceId, req, action, summary, details = null) {
  try {
    await db.query("SAVEPOINT aud");
    await db.query("INSERT INTO invoice_audit (invoice_id, user_id, action, summary, details) VALUES ($1, $2, $3, $4, $5::jsonb)", [invoiceId, currentUserId(req), action, String(summary).slice(0, 500), details ? JSON.stringify(details) : null]);
    await db.query("RELEASE SAVEPOINT aud");
  } catch (e) { try { await db.query("ROLLBACK TO SAVEPOINT aud"); } catch (_) { /* ignore */ } console.error("audit:", e.code, e.message); }
}
const fmtMoney = (n) => Number(n || 0).toLocaleString("en-LK", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const fmtDisc = (mode, v) => (Number(v) > 0 ? (mode === "PERCENT" ? `${Number(v)}%` : `Rs. ${fmtMoney(v)}`) : "none");
// the item leaves the stock (counter sale) / comes back (line removed): one movement in the stock ledger
async function stockOut(db, { partId, qty, invoiceNo, userId, note = "Counter sale", jobId = null, locationId = null, technician = null, signature = null }) {
  const inv = loadSibling(["inventory.routes", "inventory", "Inventory"]);
  const bal = locationId ? await db.query("SELECT location_id AS loc FROM stock_balance WHERE part_id = $1 AND location_id = $3 AND qty_on_hand - qty_reserved >= $2", [partId, qty, locationId]) : await db.query("SELECT location_id AS loc, (qty_on_hand - qty_reserved)::float AS free FROM stock_balance WHERE part_id = $1 AND qty_on_hand - qty_reserved >= $2 ORDER BY qty_on_hand DESC LIMIT 1", [partId, qty]);
  if (!bal.rowCount) {
    const t = await db.query("SELECT COALESCE(SUM(qty_on_hand - qty_reserved), 0)::float AS free FROM stock_balance WHERE part_id = $1", [partId]);
    throw saleErr(400, `Not enough stock (available ${Math.max(0, t.rows[0].free)})`);
  }
  await inv.postMovement(db, { partId, locationId: bal.rows[0].loc, type: "ISSUE", qty: -qty, refNo: invoiceNo, note, userId, jobId, technician, signature });
  return bal.rows[0].loc;
}
async function stockBack(db, { partId, qty, locationId, invoiceNo, userId, note = "Counter sale line removed", jobId = null }) {
  const inv = loadSibling(["inventory.routes", "inventory", "Inventory"]);
  const loc = locationId || (await db.query("SELECT id FROM stock_location WHERE is_active ORDER BY id LIMIT 1")).rows[0]?.id;
  if (loc) await inv.postMovement(db, { partId, locationId: loc, type: "RETURN", qty, refNo: invoiceNo, note, userId, jobId });
}
const MON = ["JAN", "FEB", "MAR", "APR", "MAY", "JUN", "JUL", "AUG", "SEP", "OCT", "NOV", "DEC"];
const TOKENS = { YYYY: [4, "\\d{4}"], YY: [2, "\\d{2}"], MON: [3, "[A-Z]{3}"], MM: [2, "\\d{2}"] };
const taxPrefix = (pattern, now = new Date()) => {
  const p = Object.fromEntries(new Intl.DateTimeFormat("en-US", { timeZone: "Asia/Colombo", year: "numeric", month: "numeric" }).formatToParts(now).map((x) => [x.type, x.value]));
  const y = String(p.year), m = Number(p.month);
  return String(pattern || "").replace(/\{(YYYY|YY|MON|MM)\}/g, (_, t) => ({ YYYY: y, YY: y.slice(-2), MON: MON[m - 1], MM: String(m).padStart(2, "0") }[t]));
};
// does this invoice number belong to the tax series of the pattern? (the digits at the end are the running number)
const isTaxNo = (no, pattern) => {
  const re = String(pattern || "").split(/(\{(?:YYYY|YY|MON|MM)\})/).map((x) => (TOKENS[x.slice(1, -1)] && /^\{.*\}$/.test(x) ? TOKENS[x.slice(1, -1)][1] : x.replace(/[.*+?^${}()|[\]\\\/-]/g, "\\$&"))).join("");
  return new RegExp(`^${re}\\d+$`).test(String(no || ""));
};
// tax = true: the TAX invoice number: the pattern of Settings > Tax & invoice (default {YY}{MON}_ASPT_) + a running number (continuous, never reset), e.g. 26DEC_ASPT_0118
// (the next number is set in Settings, or:  SELECT setval('tax_invoice_no_seq', 117);  makes the next tax invoice 0118)
async function nextInvoiceNo(db, cfg, tax = false) {
  if (tax) {
    const digits = Math.min(8, Math.max(3, Number(cfg.taxDigits) || 4));
    return (await db.query("SELECT $1::text || lpad(nextval('tax_invoice_no_seq')::text, $2::int, '0') AS n", [taxPrefix(cfg.taxPattern), digits])).rows[0].n;
  }
  const prefix = String(cfg.prefix ?? "INV-").slice(0, 8), digits = Math.min(10, Math.max(3, Number(cfg.digits) || 5));
  return (await db.query("SELECT $1::text || lpad(nextval('invoice_no_seq')::text, $2::int, '0') AS n", [prefix, digits])).rows[0].n;
}

// the MAIN job of a transfer chain (A -> B -> C: the main job of C is A). Every job of the chain uses the invoice of the main job.
async function rootJobId(db, jobId) {
  try {
    const r = await db.query(
      `WITH RECURSIVE up AS (
         SELECT id, source_job_id, 0 AS depth FROM job WHERE id = $1
         UNION ALL
         SELECT j.id, j.source_job_id, up.depth + 1 FROM job j JOIN up ON j.id = up.source_job_id WHERE up.depth < 10
       ) SELECT id FROM up WHERE source_job_id IS NULL ORDER BY depth LIMIT 1`, [jobId]);
    if (r.rows[0]) return r.rows[0].id;
    return (await db.query("SELECT id FROM job WHERE id = $1", [jobId])).rows[0]?.id || null;
  } catch (_) {
    // source_job_id does not exist yet (create_dept_transfer.sql not run): every job has its own invoice
    const r = await db.query("SELECT id FROM job WHERE id = $1", [jobId]);
    return r.rows[0]?.id || null;
  }
}

// the jobs made from the main job by "Transfer to other departments" (also the ones made from those), without the main job itself
const LINKED_CTE = `WITH RECURSIVE c AS (SELECT id FROM job WHERE source_job_id = $1 UNION SELECT j.id FROM job j JOIN c ON j.source_job_id = c.id)`;
async function linkedIds(db, root) {
  try { return (await db.query(`${LINKED_CTE} SELECT id FROM c WHERE id <> $1 ORDER BY id`, [root])).rows.map((x) => x.id); } catch (_) { return []; }
}
async function linkedJobsOf(db, root) {
  try {
    return (await db.query(`${LINKED_CTE} SELECT j.id, j.job_no AS "jobNo", d.name AS department, j.status FROM job j JOIN c ON c.id = j.id LEFT JOIN department d ON d.id = j.department_id WHERE j.id <> $1 ORDER BY j.id`, [root])).rows;
  } catch (_) { return []; }
}
// the approved charges of every linked job (its Customer Approval, its Extra Job Scopes). The Wash fluids / wash types are added by wash_invoice.helper.js (lines W<job> / D<job>).
async function linkedLines(db, ids) {
  const out = [];
  for (const id of ids) {
    try {
      const [pre, extra] = await Promise.all([approvalLines(db, id), extraLines(db, id)]);
      out.push({ id, pre, extra });
    } catch (e) { console.error("linked job lines", id, e.message); }
  }
  return out;
}
// the lines of a linked job live in the invoice of the main job under their own source: L<job> = approved estimate, X<job> = Extra Job Scope
async function applyLinked(db, invoiceId, items) {
  for (const it of items) {
    if (it.pre?.completed) await replaceLines(db, invoiceId, `L${it.id}`, it.pre.lines);
    await replaceLines(db, invoiceId, `X${it.id}`, it.extra);
  }
}

async function recalc(db, invoiceId) {
  const inv = (await db.query("SELECT status, discount_amount::float AS d, disc_mode AS dm, disc_value::float AS dv, tax_enabled AS t, tax_inclusive AS ti, tax_percent::float AS p, returned_amount::float AS ra, refunded_amount::float AS fa FROM invoice WHERE id = $1 FOR UPDATE", [invoiceId])).rows[0];
  // the discount of every item: a percentage of the item amount, or an amount (never more than the item amount)
  await db.query(
    `UPDATE invoice_line SET disc_amount = LEAST(amount, GREATEST(0, CASE WHEN disc_mode = 'PERCENT' THEN ROUND(amount * disc_value / 100, 2) ELSE disc_value END)) WHERE invoice_id = $1`, [invoiceId]);
  const t = (await db.query("SELECT COALESCE(SUM(amount), 0)::float AS s, COALESCE(SUM(disc_amount), 0)::float AS d FROM invoice_line WHERE invoice_id = $1", [invoiceId])).rows[0];
  const sub = r2(t.s), net = r2(t.s - t.d);                       // sub = before the item discounts, net = after them
  // the discount of the whole invoice: a percentage of the net amount, or an amount
  const discount = Math.min(inv.dm === "PERCENT" ? r2(net * inv.dv / 100) : r2(inv.d), net);
  const taxable = r2(net - discount);
  // VAT included in the prices: the VAT is taken OUT of the amount (taxable x p / (100 + p)) and the total stays the same; otherwise it is added on top
  const incl = Boolean(inv.t && inv.ti);
  const tax = inv.t ? (incl ? r2(taxable - taxable / (1 + inv.p / 100)) : r2(taxable * inv.p / 100)) : 0;
  const gross = incl ? taxable : r2(taxable + tax);
  const total = r2(Math.max(0, gross - inv.ra));                   // what the customer owes after the items he returned
  const paid = r2(Math.max(0, (await db.query("SELECT COALESCE(SUM(amount), 0)::float AS s FROM invoice_payment WHERE invoice_id = $1 AND voided_at IS NULL AND method <> 'CREDIT'", [invoiceId])).rows[0].s - inv.fa));   // money received - money given back / moved to the exchange invoice   // "Credit (on account)" is not money received: it stays unpaid until it is paid later
  const status = inv.status === "CANCELLED" ? "CANCELLED" : (total > 0 && paid >= total) || (inv.ra > 0 && total <= 0.005) ? "PAID" : paid > 0 ? "PARTIAL" : "UNPAID";   // everything returned = settled
  await db.query("UPDATE invoice SET subtotal = $2, discount_amount = $3, tax_amount = $4, total = $5, paid_amount = $6, status = $7, gross_total = $8, updated_at = CURRENT_TIMESTAMP WHERE id = $1", [invoiceId, sub, discount, tax, total, paid, status, gross]);
}
 
// the lines of the approved statement (same amounts as the Customer Approval total, price adjustment included in each line)
async function approvalLines(db, jobId) {
  const { helpers } = loadSibling(["customer_approval.routes", "customer_approval", "customerApproval", "customer-approval", "customerApproval.routes"]);
  if (!helpers) throw new Error("customer approval routes file: add `module.exports.helpers = { context, loadSaved, billable, totals };` at its end");
  const [ctx, saved] = await Promise.all([helpers.context(db, jobId), helpers.loadSaved(db, jobId)]);
  const { labour, parts, quotes } = helpers.billable(saved, ctx);   // the same lines as the Customer Approval estimate (agreed scope; the parts / third-party items the customer brings are not charged)
  const pct = Number(ctx.markupPercent) || 0;
  const adjU = (u, own) => Math.round((Number(u) || 0) * (100 + (own ?? pct))) / 100;                           // repair + manual lines (own = the line's own %)
  const spct = Number(ctx.sparePercent ?? ctx.markupPercent) || 0;
  const adjS = (u, own) => Math.round((Number(u) || 0) * (100 + (own ?? spct))) / 100;                          // spare parts + quotations (own %)
  const out = [];
  const add = (kind, description, qty, amount, manual = false, spareKey = null) => { if (amount > 0) out.push({ kind, description: String(description).slice(0, 300), qty: Number(qty) || 1, amount: r2(amount), manual: Boolean(manual), spareKey }); };
  if (saved.includeSpareParts) {
    for (const p of parts) add("PART", `${p.name}${p.brand ? ` (${p.brand})` : ""}`, p.qty, p.qty * adjS(p.unitPrice, p.markupPercent), p.manual, Number.isInteger(Number(p.id)) && p.id !== null && p.id !== "" ? `P${Number(p.id)}` : null);
    for (const q of quotes || ctx.quotes) add("QUOTE", `${q.description} (third party)`, 1, adjS(q.quotedPrice));
  }
  if (saved.includeLabour) for (const l of labour) add("LABOUR", l.description, l.qty || 1, (l.qty || 1) * adjU(l.unitPrice ?? l.amount, l.markupPercent), l.manual);
  // warranty claims are listed on the invoice but NOT charged (amount 0); the value they would have cost is written in the description
  const own = [...(Array.isArray(saved.clientParts) ? saved.clientParts : []), ...(Array.isArray(saved.unusedParts) ? saved.unusedParts : [])].map(Number);   // brought by the customer, or marked "Not used"
  const claim = (description, qty, value) => out.push({ kind: "WARRANTY", description: `${String(description).slice(0, 220)} - Warranty claim (not charged${value > 0 ? `, value LKR ${r2(value).toLocaleString("en-LK", { minimumFractionDigits: 2 })}` : ""})`, qty: Number(qty) || 1, amount: 0 });
  if (saved.includeSpareParts) for (const p of ctx.parts || []) if (p.warrantyClaim && !(saved.partsBy === "CLIENT" && own.includes(Number(p.id)))) claim(`${p.name}${p.brand ? ` (${p.brand})` : ""}`, p.qty, p.qty * adjS(p.unitPrice, p.markupPercent));
  if (saved.includeLabour) for (const l of ctx.labour || []) if (l.warrantyClaim) claim(l.description, l.qty || 1, (l.qty || 1) * adjU(l.unitPrice ?? l.amount, l.markupPercent));
  for (const m of saved.manualItems || []) add("OTHER", m.description || "Other", 1, adjU(Number(m.amount) || 0), true);
  for (const o of (saved.washItems || [])) add("WASH", o.name || o.description || "Wash", 1, Number(o.price) || 0);
  return { lines: out, completed: Boolean(saved.completedAt) };
}
 
let fromInvoiceCol = false;
async function ensureFromInvoiceCol() {
  if (fromInvoiceCol) return true;
  try {
    await pool.query("ALTER TABLE public.job_spare_part ADD COLUMN IF NOT EXISTS from_invoice boolean NOT NULL DEFAULT false");
    await pool.query("ALTER TABLE public.job_spare_quote ADD COLUMN IF NOT EXISTS from_invoice boolean NOT NULL DEFAULT false, ADD COLUMN IF NOT EXISTS qty integer NOT NULL DEFAULT 1");
    fromInvoiceCol = true;
  } catch (e) { console.error("from_invoice column:", e.code, e.message); }
  return fromInvoiceCol;
}
// the approved Extra Job Scope lines (the scope was completed with a customer decision)
async function extraLines(db, jobId) {
  const pctRow = await db.query("SELECT COALESCE(price_markup_percent, 0)::float AS p, COALESCE(spare_markup_percent, price_markup_percent, 0)::float AS sp FROM job WHERE id = $1", [jobId]).catch(() => ({ rows: [] }));
  const jobPct = pctRow.rows[0]?.p || 0, jobSparePct = pctRow.rows[0]?.sp ?? jobPct;
  const rows = await db.query("SELECT id, seq, data FROM job_extra_scope WHERE job_id = $1 AND status IN ('APPROVED', 'PARTIAL') ORDER BY seq", [jobId]).catch(() => ({ rows: [] }));
  const out = [];
  for (const row of rows.rows) {
    const d = row.data || {};
    const pct = d.markupPercent ?? jobPct;
    const adj = (u, own) => Math.round((Number(u) || 0) * (100 + (own ?? pct))) / 100;            // repair lines (own = the line's individual %)
    const sparePct = d.sparePercent ?? (d.markupPercent != null ? d.markupPercent : jobSparePct);  // spare parts + quotations
    const adjS = (u, own) => Math.round((Number(u) || 0) * (100 + (own ?? sparePct))) / 100;
    const agreed = (x) => d.decision !== "PARTIAL" || (d.agreedScope || []).includes(x.id);
    for (const x of d.labour || []) if (agreed(x)) out.push({ kind: "LABOUR", description: `Extra: ${x.label || x.description || "Repair"}`.slice(0, 300), qty: x.qty || 1, amount: r2((x.qty || 1) * adj(x.amount, x.markupPercent)), spareKey: x.id != null ? `EL${row.id}:${x.id}` : null });
    for (const x of d.parts || []) if (!(d.partsBy === "CLIENT" && ((d.clientParts || []).includes(x.id) || (d.unusedParts || []).includes(x.id)))) out.push({ kind: "PART", description: `Extra: ${x.name}${x.brand ? ` (${x.brand})` : ""}`.slice(0, 300), qty: x.qty || 1, amount: r2((x.qty || 1) * adjS(x.unitPrice, x.markupPercent)), manual: !x.partId, spareKey: x.partId && x.id != null ? `E${row.id}:${x.id}` : null });
    for (const x of d.quotes || []) if (!(d.partsBy === "CLIENT" && ((d.clientParts || []).includes(x.id) || (d.unusedParts || []).includes(x.id)))) out.push({ kind: "QUOTE", description: `Extra: ${x.description} (third party)`.slice(0, 300), qty: x.qty || 1, amount: r2((x.qty || 1) * adjS(x.price, x.markupPercent)), spareKey: x.id != null ? `EQ${row.id}:${x.id}` : null });
  }
  // the inventory items added in the Extra Job Scope window: ordered from Inventory, charged on the invoice only (not in the Customer Approval estimate)
  if (await ensureFromInvoiceCol()) {
    const adjW = (u, own) => Math.round((Number(u) || 0) * (100 + (own ?? jobSparePct))) / 100;
    const ws = await db.query("SELECT id, name, brand, qty::float AS qty, unit_price::float AS price, markup_percent::float AS own FROM job_spare_part WHERE job_id = $1 AND from_invoice AND qty > 0 ORDER BY id", [jobId]).catch(() => ({ rows: [] }));
    for (const x of ws.rows) out.push({ kind: "PART", description: `${x.name}${x.brand ? ` (${x.brand})` : ""}`.slice(0, 300), qty: x.qty || 1, amount: r2((x.qty || 1) * adjW(x.price, x.own)), spareKey: `P${x.id}` });
    // third party items requested in the window: on the invoice when Inventory has entered the price
    const wq = await db.query("SELECT id, description, qty, quoted_price::float AS price FROM job_spare_quote WHERE job_id = $1 AND from_invoice AND status = 'QUOTED' AND quoted_price > 0 ORDER BY id", [jobId]).catch(() => ({ rows: [] }));
    for (const x of wq.rows) out.push({ kind: "QUOTE", description: `${x.description} (third party)`.slice(0, 300), qty: x.qty || 1, amount: r2((x.qty || 1) * adjW(x.price)), spareKey: `Q${x.id}` });
  }
  return out.filter((l) => l.amount > 0);
}
 
async function replaceLines(db, invoiceId, source, lines) {
  // the lines are rebuilt from the approved statement; the discount given to an item stays with that item (matched by kind + description + occurrence)
  // one DELETE ... RETURNING (keeps the item discounts) and ONE multi-row INSERT: the old code made one round trip per line, which is slow when the database is not on the same machine
  const keep = new Map((await db.query("DELETE FROM invoice_line WHERE invoice_id = $1 AND source = $2 RETURNING line_key, disc_mode, disc_value::float AS v", [invoiceId, source]))
    .rows.filter((x) => x.line_key && x.v > 0).map((x) => [x.line_key, x]));
  const gone = new Set((await db.query("SELECT line_key FROM invoice_line_removed WHERE invoice_id = $1", [invoiceId]).catch(() => ({ rows: [] }))).rows.map((x) => x.line_key));   // removed by the user: not added again
  let n = source === "EXTRA" ? 1000 : /^X\d/.test(source) ? 1500 : /^L\d/.test(source) ? 500 : 0;
  const seen = new Map();
  const c = { kind: [], desc: [], qty: [], unit: [], amt: [], ord: [], key: [], dm: [], dv: [], man: [], sk: [] };
  for (const l of lines) {
    n += 1;
    const base = `${source}|${l.kind}|${l.description}`;
    const occ = (seen.get(base) || 0) + 1; seen.set(base, occ);
    const key = `${base}|${occ}`, d = keep.get(key);
    if (gone.has(key)) continue;
    c.kind.push(l.kind); c.desc.push(l.description); c.qty.push(l.qty); c.unit.push(r2(l.amount / (l.qty || 1))); c.amt.push(l.amount); c.ord.push(n);
    c.key.push(key); c.dm.push(d ? d.disc_mode : "AMOUNT"); c.dv.push(d ? d.v : 0); c.man.push(Boolean(l.manual)); c.sk.push(l.spareKey || null);
  }
  if (!c.kind.length) return;
  await db.query(
    `INSERT INTO invoice_line (invoice_id, source, kind, description, qty, unit_price, amount, sort_order, line_key, disc_mode, disc_value, is_manual, spare_key)
     SELECT $1, $2, t.kind, t.d, t.q, t.u, t.a, t.o, t.k, t.dm, t.dv, t.m, t.sk
       FROM unnest($3::text[], $4::text[], $5::numeric[], $6::numeric[], $7::numeric[], $8::int[], $9::text[], $10::text[], $11::numeric[], $12::boolean[], $13::text[]) AS t(kind, d, q, u, a, o, k, dm, dv, m, sk)
      ORDER BY t.o`,
    [invoiceId, source, c.kind, c.desc, c.qty, c.unit, c.amt, c.ord, c.key, c.dm, c.dv, c.man, c.sk]);
}
 
// creates the invoice of the job when the Customer Approval stage is completed (nothing happens if it exists, or for a transferred job)
// Departments with a Job Activation stage (Mechanical ...): the invoice is created when the job is ACTIVATED, not at Customer Approval
async function notActivatedYet(db, jobId) {
  const r = await db.query(
    `SELECT COALESCE(d.has_job_activation, false) AS en, ja.activated_at AS at
       FROM job j LEFT JOIN department d ON d.id = j.department_id LEFT JOIN job_activation ja ON ja.job_id = j.id WHERE j.id = $1`, [jobId]).catch(() => ({ rows: [] }));
  const x = r.rows[0];
  return Boolean(x && x.en && !x.at);
}
async function createInvoice(db, jobId, userId = null, isRoot = false, pre = null) {
  if (!isRoot) { const root = await rootJobId(db, jobId); if (!root || root !== jobId) return null; }
  const exists = await db.query("SELECT id FROM invoice WHERE job_id = $1", [jobId]);
  if (exists.rowCount) return exists.rows[0].id;
  if (await notActivatedYet(db, jobId)) return null;
  const { lines, completed } = pre || await approvalLines(db, jobId);
  if (!completed) return null;
  const cfg = await invoiceSettings(pool);   // read on its own connection: a failed read must not abort the caller's transaction
  const st = { p: cfg.vatPercent, defaultOn: cfg.vatDefaultOn, incl: Boolean(cfg.vatInclusive) };
  const no = await nextInvoiceNo(db, cfg, Boolean(st.defaultOn));
  const ins = await db.query("INSERT INTO invoice (invoice_no, job_id, tax_enabled, tax_percent, tax_inclusive, created_by) VALUES ($1, $2, $3, $4, $5, $6) RETURNING id", [no, jobId, st.defaultOn, st.p, st.incl, userId]);
  await replaceLines(db, ins.rows[0].id, "APPROVAL", lines);
  await recalc(db, ins.rows[0].id);
  return ins.rows[0].id;
}
 
async function jobInfo(db, jobId) {
  const r = await db.query(
    `SELECT j.id, j.job_no AS "jobNo", j.reg_no AS "regNo", j.status, j.current_stage_no AS "stageNo", d.name AS "departmentName",
            c.customer_name AS "customerName", c.contact_number AS "contactNumber", COALESCE(j.mileage_km, (SELECT v.mileage_km FROM customer_vehicle v WHERE v.id = j.vehicle_id)) AS "mileageKm",
            (j.status = 'COMPLETED' OR (COALESCE((to_jsonb(d)->>'requires_initial_approval')::boolean, false) AND COALESCE((to_jsonb(d)->>'has_dept_transfer')::boolean, false) AND (to_jsonb(d)->>'dept_transfer_stage_no') IS NOT NULL AND (j.current_stage_no > (to_jsonb(d)->>'dept_transfer_stage_no')::int OR EXISTS (SELECT 1 FROM job_stage ts WHERE ts.job_id = j.id AND ts.stage_no = (to_jsonb(d)->>'dept_transfer_stage_no')::int AND ts.status = 'COMPLETED'))) OR (COALESCE((to_jsonb(d)->>'has_job_end')::boolean, false) AND (to_jsonb(d)->>'job_end_stage_no') IS NOT NULL
              AND (j.current_stage_no > (to_jsonb(d)->>'job_end_stage_no')::int
                   OR EXISTS (SELECT 1 FROM job_stage js WHERE js.job_id = j.id AND js.stage_no = (to_jsonb(d)->>'job_end_stage_no')::int AND js.status = 'COMPLETED')))) AS "isCompleted",
            (SELECT jsonb_build_object('reason', cn.reason, 'inspectionFee', cn.inspection_fee::float, 'cancelledAt', cn.cancelled_at,
              'feeInvoiceRef', CASE WHEN cn.fee_invoice_id IS NULL THEN NULL ELSE 's' || cn.fee_invoice_id END,
              'feeInvoiceNo', (SELECT fi.invoice_no FROM invoice fi WHERE fi.id = cn.fee_invoice_id)) FROM job_cancellation cn WHERE cn.job_id = j.id) AS cancellation
     FROM job j JOIN customer c ON c.id = j.customer_id LEFT JOIN department d ON d.id = j.department_id WHERE j.id = $1`, [jobId]);
  return r.rows[0] || null;
}
 
// the company profile of the Settings module (name, logo, address, phone, email, website)
async function companyProfile(db) {
  const base = { name: "KARUNARATHNE AUTO ZONE", logoUrl: "", address: "", phone: "", email: "", website: "" };
  try {
    const r = await db.query("SELECT key, value FROM app_setting WHERE group_key = 'company'");
    const saved = Object.fromEntries(r.rows.map((x) => [x.key, x.value]));
    const old = (await db.query("SELECT company_address AS a, company_phone AS p, company_email AS e FROM invoice_setting WHERE id = 1").catch(() => ({ rows: [] }))).rows[0] || {};
    return { ...base, address: old.a || "", phone: old.p || "", email: old.e || "", ...saved };
  } catch (_) { return base; }
}
 
// the invoice settings / company profile hardly ever change: read them once per 30 seconds, not on every open
const memo = {};
const cachedSettings = async (db) => { const m = memo.cfg; if (m && Date.now() - m.t < 30000) return m.v; const v = await invoiceSettings(db); memo.cfg = { t: Date.now(), v }; return v; };
const cachedCompany = async (db) => { const m = memo.co; if (m && Date.now() - m.t < 30000) return m.v; const v = await companyProfile(db); memo.co = { t: Date.now(), v }; return v; };
// the returns / exchanges of a counter-sale invoice (newest first), with their lines
async function returnsOf(db, invoiceId) {
  const r = await db.query(
    `SELECT r.id, r.return_no AS "returnNo", r.kind, r.reason, COALESCE(r.note, '') AS note, r.total_value::float AS "totalValue", r.refund_amount::float AS "refundAmount", r.refund_method AS "refundMethod",
            r.transfer_amount::float AS "transferAmount", r.late_override AS "lateOverride", r.created_at AS "createdAt", e.invoice_no AS "exchangeInvoiceNo", r.exchange_invoice_id AS "exchangeInvoiceId",
            trim(concat(u.first_name, ' ', u.last_name)) AS "byName",
            COALESCE((SELECT json_agg(json_build_object('description', l.description, 'qty', l.qty::float, 'amount', l.amount::float, 'restock', l.restock, 'isPart', l.part_id IS NOT NULL) ORDER BY l.id) FROM sales_return_line l WHERE l.return_id = r.id), '[]'::json) AS lines
       FROM sales_return r LEFT JOIN invoice e ON e.id = r.exchange_invoice_id LEFT JOIN admin_user u ON u.id = r.created_by
      WHERE r.invoice_id = $1 ORDER BY r.id DESC`, [invoiceId]);
  return r.rows;
}
async function view(db, rootId, saleId = null) {
  const inv = (await db.query(
    `SELECT id, invoice_no AS "invoiceNo", status, subtotal::float AS subtotal, discount_amount::float AS "discountAmount", tax_enabled AS "taxEnabled", tax_inclusive AS "taxInclusive", tax_percent::float AS "taxPercent",
            tax_amount::float AS "taxAmount", total::float AS total, paid_amount::float AS "paidAmount", COALESCE(notes, '') AS notes, created_at AS "createdAt",
            disc_mode AS "discountMode", disc_value::float AS "discountValue", (job_id IS NULL) AS "isSale",
            CASE WHEN gross_total = 0 THEN total + returned_amount ELSE gross_total END::float AS "grossTotal", returned_amount::float AS "returnedAmount", refunded_amount::float AS "refundedAmount"
     FROM invoice WHERE ${saleId ? "id = $1 AND job_id IS NULL" : "job_id = $1"}`, [saleId || rootId])).rows[0];
  if (!inv) return null;
  const [lines, pays, cfg, company, returns, linkedJobs] = await Promise.all([
    db.query(`SELECT id, source, kind, description, qty::float AS qty, unit_price::float AS "unitPrice", amount::float AS amount, part_id AS "partId", COALESCE(is_manual, false) AS "isManual",
                     ((source = 'MANUAL' AND part_id IS NULL) OR (source = 'APPROVAL' AND kind = 'LABOUR') OR COALESCE(spare_key, '') ~ '^(P[0-9]+|Q[0-9]+|E[0-9]+:.+|E[LQ][0-9]+:.+)$') AS "editQty",
                     disc_mode AS "discMode", disc_value::float AS "discValue", disc_amount::float AS "discAmount", (amount - disc_amount)::float AS net, spare_key AS "spareKey", sort_order AS "sortOrder",
                     -- the department that added the line: the linked job of a W / D / L / X line, the job that owns the spare part / quote / Extra Job Scope item, else the job of the invoice
                     (SELECT d.name FROM job jj JOIN department d ON d.id = jj.department_id WHERE jj.id = COALESCE(
                        CASE WHEN invoice_line.source ~ '^[WDLX][0-9]+$' THEN substr(invoice_line.source, 2)::int END,
                        CASE WHEN invoice_line.spare_key ~ '^P[0-9]+$' THEN (SELECT COALESCE(sp.added_from_job, sp.job_id) FROM job_spare_part sp WHERE sp.id = substr(invoice_line.spare_key, 2)::int) END,
                        CASE WHEN invoice_line.spare_key ~ '^Q[0-9]+$' THEN (SELECT COALESCE(sq.added_from_job, sq.job_id) FROM job_spare_quote sq WHERE sq.id = substr(invoice_line.spare_key, 2)::int) END,
                        CASE WHEN invoice_line.spare_key ~ '^E[0-9]+:' THEN (SELECT es.job_id FROM job_extra_scope es WHERE es.id = split_part(substr(invoice_line.spare_key, 2), ':', 1)::int) END,
                        invoice_line.added_from_job,
                        (SELECT iv.job_id FROM invoice iv WHERE iv.id = invoice_line.invoice_id))) AS "deptName",
                     COALESCE((SELECT SUM(rl.qty) FROM sales_return_line rl WHERE rl.invoice_line_id = invoice_line.id), 0)::float AS "returnedQty",
                     -- a spare part of the job's list (not typed in by hand, not added on the invoice): has Inventory issued it to the job?
                     (SELECT json_build_object('qty', s.qty::float, 'issued', (s.issued_qty - s.returned_qty)::float) FROM job_spare_part s
                       WHERE invoice_line.kind = 'PART' AND invoice_line.part_id IS NULL AND s.part_id IS NOT NULL AND invoice_line.spare_key IS NOT NULL AND (
                             s.id = CASE WHEN invoice_line.spare_key ~ '^P[0-9]+$' THEN substr(invoice_line.spare_key, 2)::int END
                          OR (invoice_line.spare_key ~ '^E[0-9]+:' AND s.extra_scope_id = CASE WHEN invoice_line.spare_key ~ '^E[0-9]+:' THEN split_part(substr(invoice_line.spare_key, 2), ':', 1)::int END AND s.extra_item_id = split_part(invoice_line.spare_key, ':', 2))) LIMIT 1) AS stock
              FROM invoice_line WHERE invoice_id = $1 ORDER BY sort_order, id`, [inv.id]),
    db.query(`SELECT p.id, p.amount::float AS amount, p.method, COALESCE(p.reference, '') AS reference, COALESCE(p.note, '') AS note, to_char(p.paid_at, 'YYYY-MM-DD') AS "paidAt", p.voided_at AS "voidedAt", p.tendered::float AS tendered, to_char(p.due_date, 'YYYY-MM-DD') AS "dueDate",
                     trim(concat(u.first_name, ' ', u.last_name)) AS "receivedByName",
                     ch.id AS "chequeId", ch.status AS "chequeStatus", ch.bank_name AS "chequeBank", to_char(ch.cheque_date, 'YYYY-MM-DD') AS "chequeDate", ch.drawer_name AS "chequeDrawer", ch.return_reason AS "chequeReturnReason"
              FROM invoice_payment p LEFT JOIN admin_user u ON u.id = p.received_by LEFT JOIN public.cheque ch ON ch.payment_id = p.id WHERE p.invoice_id = $1 ORDER BY p.paid_at, p.id`, [inv.id]),
    cachedSettings(db),
    cachedCompany(db),
    inv.isSale ? returnsOf(db, inv.id) : Promise.resolve([]),
    rootId && !saleId ? linkedJobsOf(db, rootId) : Promise.resolve([]),
  ]);
  const doc = {
    footerNote: cfg.footerNote || "", terms: cfg.terms || [],
    bank: cfg.showBank && (cfg.bankName || cfg.bankAccountNo) ? { name: cfg.bankName, accountName: cfg.bankAccountName, accountNo: cfg.bankAccountNo, branch: cfg.bankBranch } : null,
  };
  // purchaser / supply details of the TAX invoice: what was typed on the invoice, else the TIN and address saved for the customer (name, tele and odometer default to the job's on the screen / document)
  const jobView = rootId && !saleId;
  const none = { rows: [] };
  // everything below is read at the same time (one round trip each is slow when the database is far away)
  const [tdr, removedLines, adjust, partsPending, quotesPending, awaitingApproval] = await Promise.all([
    (async () => {
      const t = (await db.query(`SELECT tax_buyer_tin AS "buyerTin", tax_buyer_name AS "buyerName", tax_buyer_address AS "buyerAddress", tax_buyer_tel AS "buyerTel", tax_odo AS odo, tax_place AS place,
          COALESCE(sale_customer_id, (SELECT customer_id FROM job WHERE id = invoice.job_id)) AS cid FROM invoice WHERE id = $1`, [inv.id]).catch(() => none)).rows[0] || {};
      const [prof, addr] = t.cid ? await Promise.all([
        db.query("SELECT tin, address FROM customer_tax_profile WHERE customer_id = $1", [t.cid]).catch(() => none),
        db.query("SELECT NULLIF(btrim(address), '') AS a FROM customer WHERE id = $1", [t.cid]).catch(() => none)]) : [none, none];
      return { ...t, prof: prof.rows[0] || {}, custAddr: addr.rows[0]?.a };
    })(),
    db.query("SELECT COUNT(*)::int AS n FROM invoice_line_removed WHERE invoice_id = $1", [inv.id]).then((x) => x.rows[0].n).catch(() => 0),   // estimate items taken off this invoice
    jobView ? adjustOf(db, rootId, lines.rows).catch((e) => { console.error("adjust info:", e.code, e.message); return null; }) : null,
    jobView ? db.query("SELECT items FROM extra_parts_pending WHERE job_id = $1", [rootId]).then((x) => collapsePending(x.rows[0]?.items)).catch(() => collapsePending(undefined)) : [],
    jobView ? db.query("SELECT id, description, photo_url AS \"photoUrl\", qty, status FROM job_spare_quote WHERE job_id = $1 AND from_invoice AND status <> 'QUOTED' ORDER BY id", [rootId]).then((x) => x.rows).catch(() => []) : [],
    jobView ? (async () => {
      const [pc, rows] = await Promise.all([
        jobPcts(db, rootId).catch(() => ({ spare: 0, repair: 0 })),
        db.query("SELECT a.id, a.name, a.brand, a.kind, a.qty::float AS qty, a.unit_price::float AS price, a.created_at AS \"createdAt\", trim(concat(u.first_name, ' ', u.last_name)) AS \"byName\" FROM extra_item_approval a LEFT JOIN admin_user u ON u.id = a.created_by WHERE a.job_id = $1 ORDER BY a.id", [rootId]).catch(() => none)]);
      const sp = pc.spare || 0, rp = pc.repair || 0;
      return rows.rows.map((x) => ({ ...x, amount: r2(x.qty * (Math.round((Number(x.price) || 0) * (100 + (x.kind === "PART" ? sp : rp))) / 100)) }));   // the same amount the invoice line will have (spare parts: the job's spare part %; a repair / other item: as typed)
    })() : [],
  ]);
  const prof = tdr.prof || {}, custAddr = tdr.custAddr;
  const taxDetails = { buyerTin: tdr.buyerTin ?? prof.tin ?? "", buyerName: tdr.buyerName ?? "", buyerAddress: tdr.buyerAddress ?? custAddr ?? prof.address ?? "", buyerTel: tdr.buyerTel ?? "", odo: tdr.odo ?? "", place: tdr.place ?? "" };
  return { adjust, partsPending, quotesPending, awaitingApproval, invoice: { ...inv, lineDiscount: r2(lines.rows.reduce((x, l) => x + l.discAmount, 0)), balance: r2(inv.total - inv.paidAmount), removedLines, creditAmount: r2(pays.rows.filter((p) => !p.voidedAt && p.method === "CREDIT").reduce((x, p) => x + p.amount, 0)), taxDetails, vatRegNo: cfg.vatRegNo || null, supplier: { tin: cfg.supplierTin, name: cfg.supplierName, address: cfg.supplierAddress, reg: cfg.supplierReg, tel: cfg.supplierTel }, company, doc }, lines: lines.rows, payments: pays.rows, returns, methods: cfg.methods, maxDiscountPercent: cfg.maxDiscountPercent, linkedJobs };
}
 
// GET /jobs/:id  -> the invoice of the job (created / refreshed when needed). 404 + { exists: false } before the Customer Approval is completed
// GET /list?q=&status=&from=&to=&page=&pageSize=   -> every invoice (Finance > Sales Invoice)
router.get("/list", authenticateToken, async (req, res) => {
  const q = String(req.query.q || "").trim().slice(0, 80) || null;
  const status = ["UNPAID", "PARTIAL", "PAID", "CANCELLED", "CREDIT"].includes(req.query.status) ? req.query.status : null;
  const dateOk = (v) => (/^\d{4}-\d{2}-\d{2}$/.test(String(v || "")) ? String(v) : null);
  const from = dateOk(req.query.from), to = dateOk(req.query.to);
  const pageSize = Math.min(100, Math.max(5, parseInt(req.query.pageSize, 10) || 20));
  const page = Math.max(1, parseInt(req.query.page, 10) || 1);
  const where = `WHERE ($1::text IS NULL OR i.invoice_no ILIKE '%' || $1 || '%' OR COALESCE(j.job_no, cj.job_no) ILIKE '%' || $1 || '%' OR COALESCE(j.reg_no, i.sale_reg_no) ILIKE '%' || $1 || '%' OR COALESCE(c.customer_name, i.sale_customer_name) ILIKE '%' || $1 || '%'
                        OR (i.job_id IS NOT NULL AND EXISTS (WITH RECURSIVE c AS (SELECT id FROM job WHERE source_job_id = i.job_id UNION SELECT j2.id FROM job j2 JOIN c ON j2.source_job_id = c.id) SELECT 1 FROM job lj JOIN c ON c.id = lj.id WHERE lj.job_no ILIKE '%' || $1 || '%')))
                   AND ($2::text IS NULL OR (CASE WHEN $2 = 'CREDIT' THEN (i.status IN ('UNPAID','PARTIAL') AND EXISTS (SELECT 1 FROM invoice_payment cp WHERE cp.invoice_id = i.id AND cp.method = 'CREDIT' AND cp.voided_at IS NULL)) ELSE i.status = $2 END)) AND ($3::date IS NULL OR i.created_at::date >= $3::date) AND ($4::date IS NULL OR i.created_at::date <= $4::date)`;
  const from_ = `FROM invoice i LEFT JOIN job j ON j.id = i.job_id LEFT JOIN job cj ON cj.id = i.cancelled_job_id LEFT JOIN customer c ON c.id = j.customer_id LEFT JOIN department d ON d.id = j.department_id`;
  syncOpenInvoices().catch(() => {});   // runs in the background (never makes the list wait): brings open invoices up to date with the approved estimate + Extra Job Scopes
  try {
    const [rows, sum] = await Promise.all([
      pool.query(
        `SELECT i.id, i.invoice_no AS "invoiceNo", i.job_id AS "jobId", CASE WHEN i.job_id IS NULL THEN 's' || i.id ELSE i.job_id::text END AS ref, (i.job_id IS NULL AND i.cancelled_job_id IS NULL) AS "isSale", (i.cancelled_job_id IS NOT NULL) AS "isCancelFee",
                COALESCE((WITH RECURSIVE c AS (SELECT id FROM job WHERE source_job_id = i.job_id UNION SELECT j2.id FROM job j2 JOIN c ON j2.source_job_id = c.id) SELECT json_agg(json_build_object('jobNo', lj.job_no, 'department', ld.name) ORDER BY lj.id) FROM job lj JOIN c ON c.id = lj.id LEFT JOIN department ld ON ld.id = lj.department_id WHERE lj.id <> i.job_id), '[]'::json) AS "linkedJobs",
                COALESCE(j.job_no, cj.job_no) AS "jobNo", j.status AS "jobStatus", (j.status = 'COMPLETED' OR (COALESCE((to_jsonb(d)->>'requires_initial_approval')::boolean, false) AND COALESCE((to_jsonb(d)->>'has_dept_transfer')::boolean, false) AND (to_jsonb(d)->>'dept_transfer_stage_no') IS NOT NULL AND (j.current_stage_no > (to_jsonb(d)->>'dept_transfer_stage_no')::int OR EXISTS (SELECT 1 FROM job_stage ts WHERE ts.job_id = j.id AND ts.stage_no = (to_jsonb(d)->>'dept_transfer_stage_no')::int AND ts.status = 'COMPLETED'))) OR (COALESCE((to_jsonb(d)->>'has_job_end')::boolean, false) AND (to_jsonb(d)->>'job_end_stage_no') IS NOT NULL               AND (j.current_stage_no > (to_jsonb(d)->>'job_end_stage_no')::int                    OR EXISTS (SELECT 1 FROM job_stage js WHERE js.job_id = j.id AND js.stage_no = (to_jsonb(d)->>'job_end_stage_no')::int AND js.status = 'COMPLETED')))) AS "jobDone", COALESCE(j.reg_no, i.sale_reg_no) AS "regNo", COALESCE(c.customer_name, i.sale_customer_name) AS "customerName",
                i.status, i.subtotal::float AS subtotal, i.discount_amount::float AS discount, i.tax_amount::float AS tax, i.total::float AS total, i.paid_amount::float AS paid,
                GREATEST(i.total - i.paid_amount, 0)::float AS balance, i.created_at AS "createdAt",
                (SELECT MAX(p.paid_at) FROM invoice_payment p WHERE p.invoice_id = i.id AND p.voided_at IS NULL AND p.method <> 'CREDIT') AS "lastPaidAt",
                (i.status IN ('UNPAID','PARTIAL') AND EXISTS (SELECT 1 FROM invoice_payment cp WHERE cp.invoice_id = i.id AND cp.method = 'CREDIT' AND cp.voided_at IS NULL)) AS "onCredit",
                (SELECT to_char(MIN(cp.due_date), 'YYYY-MM-DD') FROM invoice_payment cp WHERE cp.invoice_id = i.id AND cp.method = 'CREDIT' AND cp.voided_at IS NULL AND i.status IN ('UNPAID','PARTIAL')) AS "creditDue",
                (SELECT GREATEST(CURRENT_DATE - MIN(cp.due_date), 0) FROM invoice_payment cp WHERE cp.invoice_id = i.id AND cp.method = 'CREDIT' AND cp.voided_at IS NULL AND i.status IN ('UNPAID','PARTIAL'))::int AS "overdueDays"
         ${from_} ${where} ORDER BY i.id DESC LIMIT $5 OFFSET $6`, [q, status, from, to, pageSize, (page - 1) * pageSize]),
      pool.query(
        `SELECT COUNT(*)::int AS count,
                COALESCE(SUM(i.total) FILTER (WHERE i.status <> 'CANCELLED'), 0)::float AS invoiced,
                COALESCE(SUM(i.paid_amount) FILTER (WHERE i.status <> 'CANCELLED'), 0)::float AS collected,
                COALESCE(SUM(GREATEST(i.total - i.paid_amount, 0)) FILTER (WHERE i.status <> 'CANCELLED'), 0)::float AS outstanding,
                COUNT(*) FILTER (WHERE i.status IN ('UNPAID', 'PARTIAL'))::int AS open
         ${from_} ${where}`, [q, status, from, to]),
    ]);
    const t = sum.rows[0];
    return res.json({ invoices: rows.rows, summary: t, page, pageSize, totalPages: Math.max(1, Math.ceil(t.count / pageSize)) });
  } catch (e) { console.error("invoice list:", e.code, e.message); return res.status(500).json({ message: "Server error" }); }
});

// ---- Send the invoice to the customer by SMS (Sales Invoice list row + the invoice window) ----
// GET  /invoice/sms-info?ref=<job id | s<invoice id>>   -> { invoiceNo, status, total, paid, balance, phone, name, regNo }   (the number to pre-fill)
// POST /invoice/send-sms  { ref, phone? }               -> SMS with the totals + the link of the invoice page (the same page the payment SMS links to)
async function smsInvoiceOf(ref) {
  const r = String(ref ?? "").trim();
  const bySale = /^s\d+$/.test(r);
  if (!bySale && !/^\d+$/.test(r)) return null;
  return (await pool.query(
    `SELECT i.id, i.invoice_no AS "invoiceNo", i.status, i.total::float AS total, i.paid_amount::float AS paid,
            GREATEST(i.total - i.paid_amount, 0)::float AS balance, COALESCE(j.reg_no, i.sale_reg_no) AS "regNo",
            COALESCE(NULLIF(trim(i.sale_phone), ''), NULLIF(c.alt_contact_number, ''), c.contact_number) AS phone,
            COALESCE(NULLIF(trim(i.sale_customer_name), ''), c.customer_name) AS name
       FROM invoice i LEFT JOIN job j ON j.id = i.job_id LEFT JOIN customer c ON c.id = COALESCE(i.sale_customer_id, j.customer_id)
      WHERE ${bySale ? "i.id = $1" : "i.job_id = $1"}`, [bySale ? r.slice(1) : r])).rows[0] || null;
}
// Settings > Tax & invoice > "Prices include VAT": GET /vat-mode, PUT /vat-mode { vatInclusive } (administrator only). New invoices take the value when they are created; existing invoices keep theirs.
router.get("/vat-mode", authenticateToken, async (req, res) => {
  try { const c = await invoiceSettings(pool); return res.json({ vatInclusive: Boolean(c.vatInclusive), vatDefaultOn: Boolean(c.vatDefaultOn), vatPercent: c.vatPercent }); }
  catch (e) { console.error("vat-mode:", e.code, e.message); return res.status(500).json({ message: "Server error" }); }
});
router.put("/vat-mode", authenticateToken, async (req, res) => {
  try {
    const uid = currentUserId(req);
    const u = uid ? (await pool.query("SELECT role_id, status FROM admin_user WHERE id = $1", [uid])).rows[0] : null;
    if (!u || String(u.status).toLowerCase() !== "active") return res.status(401).json({ message: "Your session is not valid. Please log in again." });
    if (Number(u.role_id) !== 1) return res.status(403).json({ message: "Only an administrator can change the settings" });
    const want = req.body?.vatInclusive === true;
    const before = Boolean((await invoiceSettings(pool)).vatInclusive);
    if (before !== want) {
      await pool.query(`INSERT INTO app_setting (group_key, key, value, updated_by) VALUES ('invoice', 'vatInclusive', $1::jsonb, $2)
                        ON CONFLICT (group_key, key) DO UPDATE SET value = EXCLUDED.value, updated_by = EXCLUDED.updated_by, updated_at = CURRENT_TIMESTAMP`, [JSON.stringify(want), uid]);
      await pool.query("INSERT INTO app_setting_log (group_key, key, old_value, new_value, changed_by) VALUES ('invoice', 'vatInclusive', $1::jsonb, $2::jsonb, $3)", [JSON.stringify(before), JSON.stringify(want), uid]);
    }
    return res.json({ vatInclusive: want });
  } catch (e) { console.error("vat-mode save:", e.code, e.message); return res.status(500).json({ message: "Server error" }); }
});
router.get("/sms-info", authenticateToken, async (req, res) => {
  try {
    const x = await smsInvoiceOf(req.query.ref);
    if (!x) return res.status(404).json({ message: "Invoice not found" });
    return res.json({ invoiceNo: x.invoiceNo, status: x.status, total: x.total, paid: x.paid, balance: x.balance, phone: x.phone || "", name: x.name || "", regNo: x.regNo || "" });
  } catch (e) { console.error("invoice sms-info:", e.code, e.message); return res.status(500).json({ message: "Server error" }); }
});
router.post("/send-sms", authenticateToken, async (req, res) => {
  try {
    let sms = null;
    for (const p of ["../services/sms.service", "./sms.service", "../sms.service"]) {
      try { sms = require(p); break; } catch (e) { if (e.code !== "MODULE_NOT_FOUND" || !String(e.message).includes(`'${p}'`)) throw e; }
    }
    if (!sms?.sendSms) return res.status(500).json({ message: "The SMS service was not found on the server" });
    const x = await smsInvoiceOf(req.body?.ref);
    if (!x) return res.status(404).json({ message: "Invoice not found" });
    if (x.status === "CANCELLED") return res.status(400).json({ message: "A cancelled invoice cannot be sent" });
    const phone = String(req.body?.phone || x.phone || "").trim();
    if (!sms.toSriLankaNumber?.(phone)) return res.status(400).json({ message: "Enter a valid mobile number (e.g. 0771234567)" });
    const token = await ensureInvoiceToken(pool, x.id);
    const app = String(process.env.PUBLIC_APP_URL || req.headers.origin || "").replace(/\/+$/, "");
    const api = String(process.env.PUBLIC_API_URL || `${req.headers["x-forwarded-proto"] || req.protocol}://${req.get("host")}`).replace(/\/+$/, "");
    const mount = req.baseUrl || "/invoice";
    const link = app ? `${app}/invoice/${token}?p=${encodeURIComponent(mount)}` : `${api}${mount}/public/invoice/${token}`;
    const company = (await sms.getSmsSettings?.().catch(() => null))?.companyName || "KARUNARATHNE AUTO ZONE";
    const text = `${company}: Invoice ${x.invoiceNo}${x.regNo ? ` for ${x.regNo}` : ""}. Total ${lkr(x.total)}.`
      + (x.paid > 0 ? ` Paid ${lkr(x.paid)}.` : "")
      + (x.balance > 0 ? ` Balance ${lkr(x.balance)}.` : " Paid in full.") + ` View your invoice: ${link}`;
    const out = await sms.sendSms(phone, text, { kind: "invoice" });
    if (!out?.sent) return res.status(502).json({ message: out?.error || "The SMS could not be sent" });
    const cl = await pool.connect();   // audit() uses a savepoint, so it needs a transaction
    try { await cl.query("BEGIN"); await audit(cl, x.id, req, "SMS", `Invoice sent by SMS to ${out.to}`); await cl.query("COMMIT"); }
    catch (e) { try { await cl.query("ROLLBACK"); } catch (_) { /* ignore */ } console.error("invoice sms audit:", e.message); }
    finally { cl.release(); }
    return res.json({ ok: true, to: out.to, invoiceNo: x.invoiceNo });
  } catch (e) { console.error("invoice send-sms:", e.code, e.message); return res.status(500).json({ message: "Server error" }); }
});

// Re-reads the approved estimate and the approved Extra Job Scopes into every open invoice (UNPAID, no payment, job not cancelled),
// the same refresh that happens when an invoice is opened, so the list totals are never behind.
let syncRunning = false, syncLast = 0;
async function syncOpenInvoices() {
  if (syncRunning || Date.now() - syncLast < 30000) return;     // one run at a time, at most every 30 s
  syncRunning = true;
  try { await syncOpenInvoicesNow(); } finally { syncRunning = false; syncLast = Date.now(); }
}
// Re-reads the approved estimate + Extra Job Scopes into the lines of ONE open invoice (UNPAID, no payment). One at a time per job.
const refreshing = new Set();
async function refreshOne(root, sig) {
  if (refreshing.has(root)) return;
  refreshing.add(root);
  try {
    const lids = await linkedIds(pool, root);
    const [pre, extra, lk] = await Promise.all([approvalLines(pool, root), extraLines(pool, root), linkedLines(pool, lids)]);
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      const inv = (await client.query("SELECT id, status FROM invoice WHERE job_id = $1 AND status <> 'CANCELLED' FOR UPDATE", [root])).rows[0];
      if (inv) {
        const paid = (await client.query("SELECT COUNT(*)::int AS n FROM invoice_payment WHERE invoice_id = $1 AND voided_at IS NULL", [inv.id])).rows[0].n;
        const open = inv.status === "UNPAID" && paid === 0;
        if (open) {   // the main job's own lines change only while nothing is paid
          if (pre?.completed) await replaceLines(client, inv.id, "APPROVAL", pre.lines);
          await replaceLines(client, inv.id, "EXTRA", extra);
        }
        // the charges of the transferred jobs are added also after a payment (the customer owes them in addition), like the Wash fluids
        if (lk.length) await applyLinked(client, inv.id, lk);
        if (open || lk.length) await recalc(client, inv.id);
      }
      await client.query("COMMIT");
      if (sig) refreshed.set(root, { sig, t: Date.now() });
    } catch (e) { try { await client.query("ROLLBACK"); } catch (_) { /* ignore */ } console.error("refresh invoice", root, e.code, e.message); }
    finally { client.release(); }
  } catch (e) { console.error("refresh invoice (read)", root, e.code, e.message); }
  finally { refreshing.delete(root); }
}
async function syncOpenInvoicesNow() {
  let ids = [];
  try {
    ids = (await pool.query(
      `SELECT i.job_id AS id FROM invoice i
       WHERE i.job_id IS NOT NULL AND i.status = 'UNPAID'
         AND NOT EXISTS (SELECT 1 FROM invoice_payment p WHERE p.invoice_id = i.id AND p.voided_at IS NULL)
         AND NOT EXISTS (SELECT 1 FROM job_cancellation c WHERE c.job_id = i.job_id)
       ORDER BY i.id DESC LIMIT 60`)).rows.map((r) => r.id);
  } catch (e) { console.error("sync open invoices (list):", e.code, e.message); return; }
  for (const root of ids) {
    const sig = await jobSignature(root);
    const seen = refreshed.get(root);
    if (sig && seen && seen.sig === sig && Date.now() - seen.t < 600000) continue;   // nothing changed since the last refresh: no heavy reads
    await refreshOne(root, sig);
  }
}

// A cheap fingerprint of everything an invoice is built from (estimate, extra scopes, repair / spare lines). The heavy refresh
// of the invoice lines only runs when it changed (or after 90 s).
const refreshed = new Map();
async function jobSignature(root) {
  try {
    const ids = [root, ...(await linkedIds(pool, root))];   // the transferred jobs count too
    const r = await pool.query(
      `SELECT (SELECT string_agg(updated_at::text, ',' ORDER BY job_id) FROM job_customer_approval WHERE job_id = ANY($2::int[])) AS a,
              (SELECT md5(COALESCE(string_agg(x::text, ',' ORDER BY x.id), '')) FROM job_extra_scope x WHERE x.job_id = ANY($2::int[])) AS b,
              (SELECT md5(COALESCE(string_agg(x::text, ',' ORDER BY x.id), '')) FROM job_spare_part x WHERE x.job_id = ANY($2::int[])) AS c,
              (SELECT md5(COALESCE(string_agg(x::text, ',' ORDER BY x.id), '')) FROM job_repair_item x WHERE x.job_id = ANY($2::int[])) AS d,
              (SELECT md5(COALESCE(string_agg(x::text, ',' ORDER BY x.id), '')) FROM job_spare_quote x WHERE x.job_id = ANY($2::int[])) AS g,
              (SELECT price_markup_percent::text || '/' || COALESCE(spare_markup_percent::text, '-') FROM job WHERE id = $1) AS e,
              (SELECT COUNT(*) FROM invoice_line l JOIN invoice i ON i.id = l.invoice_id WHERE i.job_id = $1) AS f`, [root, ids]);
    return JSON.stringify(r.rows[0]);
  } catch (_) { return null; }
}
router.get("/jobs/:id", authenticateToken, async (req, res) => {
  const ref = parseRef(req.params.id);
  if (ref && ref.sale) {                                    // counter sale: no job, no Customer Approval
    try {
      const [v, permissions] = await Promise.all([view(pool, null, ref.sale), permsOf(req)]);
      if (!v) return res.status(404).json({ message: "Invoice not found" });
      const x = (await pool.query("SELECT i.sale_customer_name AS n, i.sale_phone AS p, i.sale_reg_no AS r, cj.job_no AS \"cjNo\" FROM invoice i LEFT JOIN job cj ON cj.id = i.cancelled_job_id WHERE i.id = $1", [ref.sale])).rows[0] || {};
      const job = { id: req.params.id, jobNo: x.cjNo ? `${x.cjNo} (cancelled job)` : "Counter sale", cancelFeeOf: x.cjNo || null, regNo: x.r || "-", customerName: x.n || "Walk-in customer", contactNumber: x.p || null, departmentName: null, status: null };
      return res.json({ job, ...v, permissions, viewedJobId: req.params.id, rootJobId: req.params.id });
    } catch (e) { console.error("load sale invoice:", e.code, e.message); return res.status(500).json({ message: "Server error" }); }
  }
  const jobId = toInt(req.params.id);
  if (!Number.isInteger(jobId)) return res.status(400).json({ message: "Invalid job" });
  const root = await rootJobId(pool, jobId).catch(() => null);   // outside the transaction (a failed query would abort it)
  if (!root) return res.status(404).json({ message: "Job not found" });
  // The invoice already exists: answer from the database straight away (every database round trip counts).
  //  - cancelled / has payments: its lines never change any more -> just read it
  //  - open: if the estimate / extra scopes / lines changed, the refresh runs in the background and the screen asks again ("refreshing")
  const T0 = Date.now();
  // everything is asked at the same time (one round trip instead of four in a row)
  const [cur0r, sigNow, jobNow, vNow, permissions, lidsNow] = await Promise.all([
    pool.query(`SELECT i.id, i.status, EXISTS (SELECT 1 FROM invoice_payment p WHERE p.invoice_id = i.id AND p.voided_at IS NULL) AS "hasPay" FROM invoice i WHERE i.job_id = $1`, [root]).catch(() => ({ rows: [] })),
    jobSignature(root),
    jobInfo(pool, root).catch(() => null),
    view(pool, root).catch(() => null),
    permsOf(req),
    linkedIds(pool, root),
  ]);
  const cur0 = cur0r.rows[0];
  if (cur0 && vNow) {
    let stale = false;
    if (cur0.status !== "CANCELLED" && (!cur0.hasPay || lidsNow.length > 0)) {   // with transferred jobs the invoice is brought up to date also after a payment
      const seen = refreshed.get(root);
      stale = !(sigNow && seen && seen.sig === sigNow && Date.now() - seen.t < 90000);
      if (stale) refreshOne(root, sigNow);   // background
    }
    if (Date.now() - T0 > 700) console.log(`[invoice open] job ${root} ${Date.now() - T0} ms${stale ? " (refresh in background)" : ""}`);
    return res.json({ job: jobNow, ...vNow, permissions, viewedJobId: jobId, rootJobId: root, refreshing: stale || refreshing.has(root) });
  }
  const T1 = T0;
  const sig = null;
  // everything that is only READ (the approved statement, the extra scope lines) is read before the transaction:
  // those reads tolerate a missing table, and a failed query inside a transaction would abort all the rest of it
  let pre = null, extra = [], lk = [];
  try {
    // the estimate / extra scope lines are only used while the invoice is open (no payment, not cancelled) or when it must be created
    const cur = (await pool.query(`SELECT i.status, (SELECT COUNT(*)::int FROM invoice_payment p WHERE p.invoice_id = i.id AND p.voided_at IS NULL) AS paid FROM invoice i WHERE i.job_id = $1`, [root])).rows[0];
    if (!cur || (cur.status !== "CANCELLED" && cur.paid === 0)) [pre, extra] = await Promise.all([approvalLines(pool, root), extraLines(pool, root)]);
    if (!cur || cur.status !== "CANCELLED") lk = await linkedLines(pool, await linkedIds(pool, root));
  } catch (e) { console.error("load invoice (read):", e.code, e.message, e.stack); return res.status(500).json({ message: "Server error" }); }
  const cancelledJob = (await pool.query("SELECT 1 FROM job_cancellation WHERE job_id = $1", [jobId]).catch(() => ({ rowCount: 0 }))).rowCount > 0
    || (await pool.query("SELECT 1 FROM job_cancellation WHERE job_id = $1", [root]).catch(() => ({ rowCount: 0 }))).rowCount > 0;
  if (cancelledJob && !(await pool.query("SELECT 1 FROM invoice WHERE job_id = $1", [root])).rowCount) return res.status(404).json({ exists: false, message: "This job was cancelled and has no invoice" });
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    let id = await createInvoice(client, root, currentUserId(req), true, pre);
    if (!id) { await client.query("ROLLBACK"); return res.status(404).json({ exists: false, message: "The invoice is created when the job is activated" }); }
    // the approved Extra Job Scope lines are kept up to date until the invoice has payments
    const inv = (await client.query("SELECT status FROM invoice WHERE id = $1", [id])).rows[0];
    // the approved statement lines are refreshed from the Customer Approval while the invoice has no payment (so the invoice always matches the approved estimate)
    const paidRows = (await client.query("SELECT COUNT(*)::int AS n FROM invoice_payment WHERE invoice_id = $1 AND voided_at IS NULL", [id])).rows[0].n;
    if (!cancelledJob && inv.status !== "CANCELLED" && paidRows === 0 && pre?.completed) await replaceLines(client, id, "APPROVAL", pre.lines);
    if (!cancelledJob && inv.status !== "CANCELLED" && paidRows === 0) { await replaceLines(client, id, "EXTRA", extra); await recalc(client, id); }
    if (!cancelledJob && inv.status !== "CANCELLED" && lk.length) { await applyLinked(client, id, lk); await recalc(client, id); }
    await client.query("COMMIT");
    const T3 = Date.now();
    const [job, v] = await Promise.all([jobInfo(pool, root), view(pool, root)]);
    if (Date.now() - T0 > 700) console.log(`[invoice open] job ${root} ${Date.now() - T0} ms: signature ${T1 - T0}, lines+refresh ${T3 - T1}, read ${Date.now() - T3}`);
    return res.json({ job, ...v, permissions: await permsOf(req), viewedJobId: jobId, rootJobId: root });
  } catch (e) {
    try { await client.query("ROLLBACK"); } catch (_) { /* ignore */ }
    console.error("load invoice:", e.code, e.message, e.detail || "", e.stack);
    return res.status(500).json({ message: "Server error" });
  } finally { client.release(); }
});
 
async function withInvoice(req, res, fn) {
  await ensureFromInvoiceCol();
  const ref = parseRef(req.params.id);
  if (!ref) return res.status(400).json({ message: "Invalid job" });
  const root = ref.job ? await rootJobId(pool, ref.job).catch(() => null) : null;
  const permsP = permsOf(req);   // runs on its own connection while the invoice is locked and changed
  permsP.catch(() => {});
  const client = await pool.connect();
  const T0 = Date.now(), marks = [];
  client.mark = (k) => marks.push(`${k}=${Date.now() - T0}ms`);   // timing: printed only when the request is slow
  try {
    await client.query("BEGIN");
    const row = ref.sale
      ? (await client.query("SELECT id, status, invoice_no AS \"no\", true AS sale, total::float AS total, paid_amount::float AS paid, returned_amount::float AS returned, created_at AS \"createdAt\", sale_customer_id AS cid, sale_customer_name AS cname, sale_phone AS cphone, sale_reg_no AS creg FROM invoice WHERE id = $1 AND job_id IS NULL FOR UPDATE", [ref.sale])).rows[0]
      : root ? (await client.query("SELECT id, status, invoice_no AS \"no\", false AS sale, total::float AS total, paid_amount::float AS paid, returned_amount::float AS returned FROM invoice WHERE job_id = $1 FOR UPDATE", [root])).rows[0] : null;
    if (!row) { await client.query("ROLLBACK"); return res.status(404).json({ message: "Invoice not found" }); }
    client.mark("lock");
    const out = await fn(client, row, root);
    client.mark("work");
    if (out && out.error) { await client.query("ROLLBACK"); return res.status(out.status || 400).json({ message: out.error }); }
    await recalc(client, row.id);
    client.mark("recalc");
    // a change (discount, tax, line edit) must never push the total below what the customer already paid
    const after = (await client.query("SELECT total::float AS total, paid_amount::float AS paid FROM invoice WHERE id = $1", [row.id])).rows[0];
    if (after && row.paid <= row.total + 0.001 && after.paid > after.total + 0.001) { await client.query("ROLLBACK"); return res.status(400).json({ message: `This change would make the invoice total (Rs. ${after.total.toFixed(2)}) less than the amount already paid (Rs. ${after.paid.toFixed(2)}). Void the payment first.` }); }
    await client.query("COMMIT");
    client.mark("commit");
    if (out && typeof out.after === "function") Promise.resolve().then(() => out.after()).catch((e) => console.error("after commit:", e.message));   // notifications: only when the change was really saved
    const [vw, permissions] = await Promise.all([view(pool, root, ref.sale || null), permsP]);
    client.mark("view");
    if (Date.now() - T0 > 1500) console.log(`invoice update SLOW ${req.method} ${req.originalUrl} total=${Date.now() - T0}ms | ${marks.join(" ")}`);
    return res.json({ ok: true, ...(out && out.extra ? out.extra : {}), ...vw, permissions });
  } catch (e) {
    try { await client.query("ROLLBACK"); } catch (_) { /* ignore */ }
    if (e.expose) return res.status(e.status || 400).json({ message: e.message });
    console.error("invoice update:", e.code, e.message);
    return res.status(500).json({ message: "Server error" });
  } finally { client.release(); }
}
 
// PUT /jobs/:id/tax-details  { buyerTin?, buyerName?, buyerAddress?, buyerTel?, odo?, place?, remember? }
// The purchaser / supply details printed on the TAX invoice. Allowed on a paid invoice too (a TIN is often missing at the end); not on a cancelled one.
// remember (default true): the TIN and address are kept for the customer, so the next tax invoice of the customer has them already.
router.put("/jobs/:id/tax-details", authenticateToken, (req, res) => withInvoice(req, res, async (db, inv) => {
  if (inv.status === "CANCELLED") return { error: "The invoice is cancelled" };
  { const d = await denied(req, "edit", "change the invoice details"); if (d) return d; }
  const b = req.body || {};
  const v = { tin: clean(b.buyerTin)?.slice(0, 40) || null, name: clean(b.buyerName)?.slice(0, 120) || null, address: clean(b.buyerAddress)?.slice(0, 250) || null,
    tel: clean(b.buyerTel)?.slice(0, 40) || null, odo: clean(b.odo)?.slice(0, 30) || null, place: clean(b.place)?.slice(0, 150) || null };
  await db.query("UPDATE invoice SET tax_buyer_tin = $1, tax_buyer_name = $2, tax_buyer_address = $3, tax_buyer_tel = $4, tax_odo = $5, tax_place = $6 WHERE id = $7", [v.tin, v.name, v.address, v.tel, v.odo, v.place, inv.id]);
  if (b.remember !== false) {
    const cid = (await db.query("SELECT COALESCE(sale_customer_id, (SELECT customer_id FROM job WHERE id = invoice.job_id)) AS cid FROM invoice WHERE id = $1", [inv.id])).rows[0]?.cid;
    if (cid) await db.query(`INSERT INTO customer_tax_profile (customer_id, tin, address) VALUES ($1, $2, $3)
      ON CONFLICT (customer_id) DO UPDATE SET tin = EXCLUDED.tin, address = EXCLUDED.address, updated_at = CURRENT_TIMESTAMP`, [cid, v.tin, v.address]);
    if (cid && v.address) await db.query("UPDATE customer SET address = $1 WHERE id = $2", [v.address, cid]).catch(() => {});   // the customer's address stays in step with what is remembered here
  }
  await audit(db, inv.id, req, "TAXINFO", `Tax invoice details: TIN ${v.tin || "-"}${v.address ? `, ${v.address}` : ""}${v.place ? `, place ${v.place}` : ""}${v.odo ? `, odo ${v.odo}` : ""}`, v);
  return null;
}));

// PUT /jobs/:id  { discountAmount?, taxEnabled?, taxPercent?, notes? }
router.put("/jobs/:id", authenticateToken, (req, res) => withInvoice(req, res, async (db, inv) => {
  if (inv.status === "CANCELLED") return { error: "The invoice is cancelled" };
  if (inv.status === "PAID") return { error: "The invoice is paid in full and locked. Void the payment first to change it." };
  if (inv.returned > 0) return { error: "This invoice has returned items and can no longer be edited" };
  const b = req.body || {};
  if (b.discountValue !== undefined || b.discountAmount !== undefined) { const d = await denied(req, "discount", "give or change a discount"); if (d) return d; }
  if (b.taxEnabled !== undefined || b.taxPercent !== undefined || b.taxInclusive !== undefined) { const d = await denied(req, "edit", "change the VAT of an invoice"); if (d) return d; }
  const before = (await db.query("SELECT disc_mode AS dm, disc_value::float AS dv, tax_enabled AS te, tax_inclusive AS ti, tax_percent::float AS tp, COALESCE(notes, '') AS notes FROM invoice WHERE id = $1", [inv.id])).rows[0];
  const sets = [], vals = [inv.id], log = [];
  const put = (col, v) => { vals.push(v); sets.push(`${col} = $${vals.length}`); };
  // the discount of the whole invoice: { discountMode: "PERCENT" | "AMOUNT", discountValue }  (discountAmount = an amount, kept for the old screens)
  if (b.discountValue !== undefined || b.discountAmount !== undefined) {
    const mode = b.discountMode === "PERCENT" ? "PERCENT" : "AMOUNT";
    const v = money(b.discountValue !== undefined ? b.discountValue : b.discountAmount, mode === "PERCENT" ? 100 : 999999999);
    if (Number.isNaN(v)) return { error: mode === "PERCENT" ? "Enter a discount between 0 and 100 %" : "Invalid discount" };
    const maxPct = Number((await invoiceSettings(db)).maxDiscountPercent);
    const t = (await db.query("SELECT COALESCE(SUM(amount - disc_amount), 0)::float AS n FROM invoice_line WHERE invoice_id = $1", [inv.id])).rows[0];
    const d = mode === "PERCENT" ? r2(t.n * v / 100) : v;
    if (d > t.n + 0.001) return { error: "The discount is more than the invoice amount" };
    const overLimit = Number.isFinite(maxPct) && maxPct < 100 && d > r2(t.n * maxPct / 100) + 0.001;
    if (overLimit && !(await permsOf(req)).discountOver) return { error: `The discount cannot be more than ${maxPct}% of the sub total. A manager can give a bigger discount.`, status: 403 };
    put("disc_mode", mode); put("disc_value", v); put("discount_amount", d);
    if (fmtDisc(before.dm, before.dv) !== fmtDisc(mode, v)) log.push(["DISCOUNT", `Invoice discount: ${fmtDisc(before.dm, before.dv)} -> ${fmtDisc(mode, v)}${overLimit ? ` (more than the ${maxPct}% limit, allowed by permission)` : ""}`, { from: { mode: before.dm, value: before.dv }, to: { mode, value: v } }]);
  }
  if (b.taxEnabled !== undefined) { put("tax_enabled", b.taxEnabled === true); if ((b.taxEnabled === true) !== before.te) log.push(["VAT", `VAT: ${before.te ? `on ${before.tp}%` : "off"} -> ${b.taxEnabled === true ? "on" : "off"}`, null]); }
  if (b.taxInclusive !== undefined) { put("tax_inclusive", b.taxInclusive === true); if ((b.taxInclusive === true) !== before.ti) log.push(["VAT", `VAT ${b.taxInclusive === true ? "included in the prices" : "added on top of the prices"}`, null]); }
  if (b.taxPercent !== undefined) { const p = money(b.taxPercent, 100); if (Number.isNaN(p)) return { error: "Invalid tax percentage" }; put("tax_percent", p); if (p !== before.tp) log.push(["VAT", `VAT percentage: ${before.tp}% -> ${p}%`, null]); }
  if (b.notes !== undefined) { const n = clean(b.notes)?.slice(0, 1000) || null; put("notes", n); if ((n || "") !== before.notes) log.push(["NOTE", "Note on the invoice changed", { from: before.notes, to: n || "" }]); }
  if (sets.length) await db.query(`UPDATE invoice SET ${sets.join(", ")} WHERE id = $1`, vals);
  // VAT switched on / off: the invoice gets a number of the other series (a tax invoice number, or the normal INV- number)
  if (b.taxEnabled !== undefined && (b.taxEnabled === true) !== before.te) {
    const cur = (await db.query("SELECT invoice_no AS no FROM invoice WHERE id = $1", [inv.id])).rows[0]?.no || "";
    const cfg2 = await invoiceSettings(pool);
    const isTax = isTaxNo(cur, cfg2.taxPattern);
    if ((b.taxEnabled === true) !== isTax) {
      // keep the number being left, and take the one this invoice already had in the other series (a new number only the first time)
      const kept = (await db.query("SELECT tax_no_kept AS t, plain_no_kept AS p FROM invoice WHERE id = $1", [inv.id])).rows[0] || {};
      if (isTax) await db.query("UPDATE invoice SET tax_no_kept = $1 WHERE id = $2", [cur, inv.id]); else await db.query("UPDATE invoice SET plain_no_kept = $1 WHERE id = $2", [cur, inv.id]);
      let no = b.taxEnabled === true ? kept.t : kept.p;
      if (no) { const used = (await db.query("SELECT 1 FROM invoice WHERE invoice_no = $1 AND id <> $2", [no, inv.id])).rowCount; if (used) no = null; }
      if (!no) no = await nextInvoiceNo(db, cfg2, b.taxEnabled === true);
      await db.query("UPDATE invoice SET invoice_no = $1 WHERE id = $2", [no, inv.id]);
      log.push(["NUMBER", `Invoice number: ${cur} -> ${no}`, null]);
    }
  }
  for (const [a, t, d] of log) await audit(db, inv.id, req, a, t, d);
  return null;
}));
 
// ---- editing the items of a job invoice from the invoice window (quantity, new inventory item -> order to Inventory) ----
// An open invoice only: not cancelled, nothing paid, nothing returned.
function openError(inv) {
  if (inv.status === "CANCELLED") return "The invoice is cancelled";
  if (inv.status === "PAID" || inv.paid > 0) return "The invoice already has a payment, so its items are locked. Void the payment first to change them.";
  if (inv.returned > 0) return "This invoice has returned items and can no longer be edited";
  return null;
}
// the lines that come from the job (approved estimate, Extra Job Scopes) are rebuilt at once, so a change on a job spare part / Extra Job Scope shows on the invoice immediately
async function refreshJobLines(db, inv, root) {
  const [pre, extra] = await Promise.all([approvalLines(db, root), extraLines(db, root)]);
  if (pre?.completed) await replaceLines(db, inv.id, "APPROVAL", pre.lines);
  await replaceLines(db, inv.id, "EXTRA", extra);
}
// ---- Inventory is told when the spare parts of a job change in the Extra Job Scope window (button, or automatically when the window is closed)
async function noteParts(db, root, desc, text) {
  if (!root) return;
  await db.query("INSERT INTO extra_parts_pending (job_id, items) VALUES ($1, jsonb_build_array(jsonb_build_object('d', $2::text, 't', $3::text))) ON CONFLICT (job_id) DO UPDATE SET items = extra_parts_pending.items || EXCLUDED.items, updated_at = now()", [root, String(desc).slice(0, 200), String(text).slice(0, 250)]).catch((e) => console.error("note parts:", e.code, e.message));
}
const collapsePending = (items) => { const m = new Map(); for (const x of Array.isArray(items) ? items : []) m.set(x.d, x.t); return [...m.values()]; };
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
// push to every user whose role has the Inventory / spare parts page (same lookup as the Drying Area request) + the toast event the Inventory screens poll
async function notifyInventory(job, lines) {
  // the title says WHAT changed and for which vehicle / job, so the notifications can be told apart in the list (the body is cut short there)
  const kinds = new Set(lines.map((t) => (/^Added/i.test(t) ? "Parts added" : /^Removed/i.test(t) ? "Parts removed" : /^Quantity/i.test(t) ? "Quantity changed" : /^Third party/i.test(t) ? "Third party request" : "Parts changed")));
  const title = `${kinds.size === 1 ? [...kinds][0] : "Parts changed"} · ${job.regNo || "-"} · ${job.jobNo}`;
  const body = `${lines.join("; ")} (Extra Job Scope)`.slice(0, 600);
  await pool.query("INSERT INTO drying_request_event (job_id, job_no, reg_no, body, updated) VALUES ($1, $2, $3, $4, true)", [job.id, job.jobNo, job.regNo, body]).catch((e) => console.error("inventory toast event:", e.code, e.message));
  const send = pushService();
  if (!send) { console.error("inventory push: the push file (exports sendPushToUser) was not found in this folder"); return 0; }
  const envIds = String(process.env.STORES_PUSH_MENU_IDS || "").split(",").map((x) => x.trim()).filter((x) => /^\d+$/.test(x) && Number(x) > 0).map(Number);
  const menu = envIds.length
    ? await pool.query("SELECT id, route FROM admin_uimenudata WHERE id = ANY($1::int[])", [envIds])
    : await pool.query(`SELECT id, route FROM admin_uimenudata WHERE status <> 'permission' AND route IS NOT NULL AND route NOT IN ('#', '') AND (route ILIKE '/inventory%' OR route ILIKE '/spare-parts%') ORDER BY (route ILIKE '/inventory%') DESC, id`);
  if (menu.rowCount === 0) { console.error("[inventory push] no Inventory menu found (set STORES_PUSH_MENU_IDS in .env): nobody was notified"); return 0; }
  const users = await pool.query(`SELECT DISTINCT u.id FROM admin_user u JOIN admin_role r ON r.id = u.role_id WHERE r.privileges::text[] && $1::text[] AND COALESCE(r.status, 'active') = 'active'`, [menu.rows.map((m) => String(m.id))]);
  const base = process.env.STORES_PUSH_URL || menu.rows.find((m) => m.route)?.route || "/inventory";
  const url = `${base}${base.includes("?") ? "&" : "?"}tab=jobcards&sub=orders&job=${job.id}`;
  let n = 0;
  for (const u of users.rows) { try { await send(u.id, { title, body, url, tag: `extra-parts-${job.id}` }); n += 1; } catch (e) { console.error("inventory push:", e.message); } }
  return n;
}
// push to the users tied to the bay of the job (User Management > Bay): the customer approved extra work, it is on the Bay board now
async function notifyBayTeam(job, items) {
  const send = pushService();
  if (!send) { console.error("bay push: the push file (exports sendPushToUser) was not found in this folder"); return 0; }
  let bay = null;
  for (const t of ["job_bay_allocation", "job_team_allocation"]) {
    try { const r = await pool.query(`SELECT bay_id FROM ${t} WHERE job_id = $1`, [job.id]); if (r.rows[0]?.bay_id) { bay = r.rows[0].bay_id; break; } } catch (_) { /* table not there */ }
  }
  if (!bay) return 0;
  const users = await pool.query("SELECT id FROM admin_user WHERE bay_id = $1", [bay]).catch(() => ({ rows: [] }));
  let n = 0;
  for (const u of users.rows) { try { await send(u.id, { title: `Extra work approved · ${job.regNo || "-"} · ${job.jobNo}`, body: `${items.join("; ")} (customer approved, see the Bay board)`.slice(0, 600), url: process.env.BAY_EXTRA_PUSH_URL || "/bay-station", tag: `extra-work-${job.id}` }); n += 1; } catch (e) { console.error("bay push:", e.message); } }
  return n;
}
// POST /jobs/:id/notify-inventory   sends the pending spare part changes of this job to Inventory (nothing pending = nothing sent)
router.post("/jobs/:id/notify-inventory", authenticateToken, async (req, res) => {
  try {
    const ref = parseRef(req.params.id);
    const root = ref && ref.job ? await rootJobId(pool, ref.job) : null;
    if (!root) return res.status(400).json({ message: "Invalid job" });
    const got = (await pool.query("DELETE FROM extra_parts_pending WHERE job_id = $1 RETURNING items", [root])).rows[0];
    const lines = collapsePending(got?.items);
    if (!lines.length) return res.json({ ok: true, sent: 0, changes: 0 });
    const job = (await pool.query("SELECT id, job_no AS \"jobNo\", reg_no AS \"regNo\" FROM job WHERE id = $1", [root])).rows[0];
    const sent = await notifyInventory(job, lines).catch((e) => { console.error("notify inventory:", e.message); return 0; });
    return res.json({ ok: true, sent, changes: lines.length });
  } catch (e) { console.error("notify inventory:", e.code, e.message); return res.status(500).json({ message: "Server error" }); }
});

// an inventory item added on the invoice is an ORDER for Inventory & Spare Parts: a spare part line of the job (Spare part orders > Needs action).
// The stock goes down only when Inventory issues it to the job.
async function orderPartToJob(db, inv, root, req, partId, qty, unitIn) {
  const p = (await db.query("SELECT id, name, brand, quality, price::float AS price FROM spare_part WHERE id = $1 AND is_active", [partId])).rows[0];
  if (!p) return { error: "Item not found" };
  const unit = unitIn === undefined || unitIn === null || unitIn === "" ? p.price : money(unitIn);
  if (Number.isNaN(unit) || !(unit > 0)) return { error: "Enter the price" };
  const avail = Number((await db.query("SELECT COALESCE(SUM(qty_on_hand - qty_reserved), 0)::float AS a FROM stock_balance WHERE part_id = $1", [partId])).rows[0].a) || 0;
  await db.query("INSERT INTO job_spare_part (job_id, part_id, name, brand, quality, qty, unit_price, price_source, stock_status, created_by, from_invoice, added_from_job) VALUES ($1, $2, $3, $4, $5, $6, $7, 'CATALOG', $8, $9, true, $10)",
    [root, p.id, p.name, p.brand, p.quality, qty, unit, avail > 0 ? "IN_STOCK" : "OUT_OF_STOCK", currentUserId(req), addedFromJob(req, root)]);
  await db.query("INSERT INTO job_spare_parts (job_id, saved_by) VALUES ($1, $2) ON CONFLICT (job_id) DO NOTHING", [root, currentUserId(req)]);
  await db.query("UPDATE job_spare_parts SET logistics_updated_at = COALESCE(logistics_updated_at, CURRENT_TIMESTAMP), updated_at = CURRENT_TIMESTAMP WHERE job_id = $1", [root]);
  await noteParts(db, root, p.name, `Added ${p.name}${p.brand ? ` (${p.brand})` : ""} x ${qty}`);
  await audit(db, inv.id, req, "ITEM_ADD", `Item ordered from Inventory: ${p.name} x ${qty} @ Rs. ${fmtMoney(unit)}`, { partId: p.id, qty, unit, order: true });
  return null;
}
// the item of an Extra Job Scope (data.parts / data.labour / data.quotes) is changed with the invoice line
async function setExtraItemQty(db, scopeId, list, itemId, qty) {
  const row = (await db.query("SELECT data FROM job_extra_scope WHERE id = $1 FOR UPDATE", [scopeId])).rows[0];
  const d = row?.data;
  if (!d || !Array.isArray(d[list])) return false;
  let hit = false;
  d[list] = d[list].map((x) => (String(x.id) === String(itemId) ? (hit = true, { ...x, qty }) : x));
  if (hit) await db.query("UPDATE job_extra_scope SET data = $2::jsonb WHERE id = $1", [scopeId, JSON.stringify(d)]);
  return hit;
}
async function setJobPartQty(db, where, args, qty) {
  const rows = (await db.query(`SELECT id, issued_qty::float AS issued, returned_qty::float AS returned, reserved_qty::float AS reserved FROM job_spare_part WHERE ${where} FOR UPDATE`, args)).rows;
  for (const s of rows) {
    const net = s.issued - s.returned;
    if (qty < net - 0.001) return { error: `${net} is already issued to the job. Return ${r2(net - qty)} to stock first (Inventory > Return to stock) to make the quantity ${qty}.` };
    if (qty < s.reserved - 0.001) return { error: `${s.reserved} is reserved for the job. Release the reservation first.` };
  }
  for (const s of rows) await db.query("UPDATE job_spare_part SET qty = $2, updated_at = CURRENT_TIMESTAMP WHERE id = $1", [s.id, qty]);
  return null;
}

// ---- price adjustment (markup %): the job's % (repairs / spare parts) and the % of one item, as set in Customer Approval and the Extra Job Scope
const pctIn = (v) => { if (v === null || v === undefined || String(v).trim() === "") return null; const n = Number(v); return Number.isFinite(n) && n > -100 && n <= 1000 ? Math.round(n * 100) / 100 : NaN; };
async function jobPcts(db, root) {
  const r = (await db.query("SELECT COALESCE(price_markup_percent, 0)::float AS p, COALESCE(spare_markup_percent, price_markup_percent, 0)::float AS sp FROM job WHERE id = $1", [root])).rows[0];
  return { repair: r?.p || 0, spare: r?.sp ?? r?.p ?? 0 };
}
// the repair item of the job (job_repair_item) behind an approved LABOUR line: matched by description, n-th line with that description = n-th item
async function repairItemFor(db, root, inv, line) {
  const same = (await db.query("SELECT id FROM invoice_line WHERE invoice_id = $1 AND source = 'APPROVAL' AND kind = 'LABOUR' AND description = $2 ORDER BY sort_order, id", [inv, line.description])).rows.map((x) => x.id);
  const n = same.indexOf(line.id);
  if (n < 0) return null;
  const items = (await db.query("SELECT id, markup_percent::float AS own FROM job_repair_item WHERE job_id = $1 AND status = 'ACTIVE' AND NOT COALESCE((to_jsonb(job_repair_item)->>'invoice_removed')::boolean, false) AND description = $2 ORDER BY id", [root, line.description])).rows;
  return items[n] || null;
}
// where is the % of this invoice line kept?  { table: "spare"|"repair"|"scope", id, list, item, own, def }
async function adjustTarget(db, root, inv, line, pcts, scopeCache = new Map(), pre = null) {   // pre: everything read in a few queries (view), instead of 1-3 queries per line
  const key = String(line.spareKey ?? line.spare_key ?? ""), m1 = /^P(\d+)$/.exec(key), m2 = /^E(\d+):(.+)$/.exec(key), m3 = /^E([LQ])(\d+):(.+)$/.exec(key);
  const scope = async (id) => { if (!scopeCache.has(id)) scopeCache.set(id, (await db.query("SELECT data FROM job_extra_scope WHERE id = $1", [id])).rows[0]?.data || {}); return scopeCache.get(id); };
  const sparePctOf = (d) => d.sparePercent ?? (d.markupPercent != null ? d.markupPercent : pcts.spare);
  if (m1 && pre) { const o = pre.spare.get(Number(m1[1])); return o !== undefined ? { table: "spare", id: Number(m1[1]), own: o, def: pcts.spare } : null; }
  if (m1) { const r = (await db.query("SELECT markup_percent::float AS own FROM job_spare_part WHERE id = $1 AND job_id = $2", [Number(m1[1]), root])).rows[0]; return r ? { table: "spare", id: Number(m1[1]), own: r.own, def: pcts.spare } : null; }
  if (m2) { const d = await scope(Number(m2[1])); const x = (d.parts || []).find((y) => String(y.id) === m2[2]); return x ? { table: "scope", id: Number(m2[1]), list: "parts", item: m2[2], own: x.markupPercent ?? null, def: sparePctOf(d) } : null; }
  if (m3) { const d = await scope(Number(m3[2])); const list = m3[1] === "L" ? "labour" : "quotes"; const x = (d[list] || []).find((y) => String(y.id) === m3[3]); return x ? { table: "scope", id: Number(m3[2]), list, item: m3[3], own: x.markupPercent ?? null, def: list === "labour" ? (d.markupPercent ?? pcts.repair) : sparePctOf(d) } : null; }
  if (pre && line.source === "APPROVAL" && line.kind === "LABOUR") {
    const n = pre.lines.filter((x) => x.source === "APPROVAL" && x.kind === "LABOUR" && x.description === line.description).map((x) => x.id).indexOf(line.id);
    const it = n < 0 ? null : (pre.repairs.get(line.description) || [])[n];
    return it ? { table: "repair", id: it.id, own: it.own, def: pcts.repair } : null;
  }
  if (pre && line.source === "MANUAL" && (line.kind === "LABOUR" || line.kind === "OTHER") && line.id) { const o = pre.mline.get(line.id); return o !== undefined ? { table: "mline", id: line.id, own: o, def: pcts.repair } : null; }
  if (line.source === "APPROVAL" && line.kind === "LABOUR") { const it = await repairItemFor(db, root, inv, line); return it ? { table: "repair", id: it.id, own: it.own, def: pcts.repair } : null; }
  if (line.source === "MANUAL" && (line.kind === "LABOUR" || line.kind === "OTHER") && line.id) {      // a repair / other item typed in the Extra Job Scope window
    const x = (await db.query("SELECT own_markup::float AS own FROM invoice_line WHERE id = $1 AND source = 'MANUAL' AND extra_work AND part_id IS NULL", [line.id])).rows[0];
    return x ? { table: "mline", id: line.id, own: x.own, def: pcts.repair } : null;
  }
  return null;
}
async function adjustOf(db, root, lines) {
  const keysOf = (re) => lines.map((l) => re.exec(String(l.spareKey ?? l.spare_key ?? ""))).filter(Boolean);
  const pids = keysOf(/^P(\d+)$/).map((m) => Number(m[1])), sids = [...new Set([...keysOf(/^E(\d+):/), ...keysOf(/^E[LQ](\d+):/)].map((m) => Number(m[1])))];
  const [pcts, invId, sp, sc, ri, ml] = await Promise.all([                       // a few queries at the same time, not 1-3 queries for every line one after the other
    jobPcts(db, root),
    db.query("SELECT id FROM invoice WHERE job_id = $1", [root]),
    pids.length ? db.query("SELECT id, markup_percent::float AS own FROM job_spare_part WHERE job_id = $1 AND id = ANY($2::int[])", [root, pids]) : { rows: [] },
    sids.length ? db.query("SELECT id, data FROM job_extra_scope WHERE id = ANY($1::int[])", [sids]) : { rows: [] },
    db.query("SELECT id, description, markup_percent::float AS own FROM job_repair_item WHERE job_id = $1 AND status = 'ACTIVE' AND NOT COALESCE((to_jsonb(job_repair_item)->>'invoice_removed')::boolean, false) ORDER BY id", [root]),
    db.query("SELECT id, own_markup::float AS own FROM invoice_line WHERE invoice_id = (SELECT id FROM invoice WHERE job_id = $1) AND source = 'MANUAL' AND extra_work AND part_id IS NULL", [root]),
  ]);
  const inv = invId.rows[0]?.id, out = {}, cache = new Map();
  for (const x of sc.rows) cache.set(x.id, x.data || {});
  for (const id of sids) if (!cache.has(id)) cache.set(id, {});
  const pre = { lines, spare: new Map(sp.rows.map((x) => [x.id, x.own])), repairs: new Map(), mline: new Map(ml.rows.map((x) => [x.id, x.own])) };
  for (const x of ri.rows) { if (!pre.repairs.has(x.description)) pre.repairs.set(x.description, []); pre.repairs.get(x.description).push(x); }
  for (const l of lines) {
    if ((l.source === "MANUAL" && l.kind !== "LABOUR" && l.kind !== "OTHER") || l.kind === "WASH" || l.kind === "WARRANTY") continue;
    const t = await adjustTarget(db, root, inv, l, pcts, cache, pre).catch(() => null);
    if (t) out[l.id] = { own: t.own, pct: t.own ?? t.def };
  }
  return { repairPct: pcts.repair, sparePct: pcts.spare, lines: out };
}

// an item of the job is removed from the invoice (Extra work window): an Extra Job Scope item leaves the scope, a spare part line that Inventory has not issued / reserved leaves the job's spare part orders
async function removeExtraItem(db, scopeId, list, itemId) {
  const row = (await db.query("SELECT data FROM job_extra_scope WHERE id = $1 FOR UPDATE", [scopeId])).rows[0];
  const d = row?.data;
  if (!d || !Array.isArray(d[list])) return false;
  const left = d[list].filter((x) => String(x.id) !== String(itemId));
  if (left.length === d[list].length) return false;
  d[list] = left;
  await db.query("UPDATE job_extra_scope SET data = $2::jsonb WHERE id = $1", [scopeId, JSON.stringify(d)]);
  return true;
}
async function removeJobPartRows(db, where, args) {
  const rows = (await db.query(`SELECT id, extra_scope_id AS scope, extra_item_id AS item, issued_qty::float AS issued, returned_qty::float AS returned, reserved_qty::float AS reserved FROM job_spare_part WHERE ${where} FOR UPDATE`, args)).rows;
  for (const s of rows) {
    if (s.issued - s.returned > 0.001) return { error: "This spare part is already issued from inventory. Return it to stock first (Inventory > Return to stock) to remove it." };
    if (s.reserved > 0.001) return { error: "This spare part is reserved by Inventory. Release the reservation first (Inventory > Spare part orders) to remove it." };
  }
  for (const s of rows) {
    if (s.issued > 0) await db.query("UPDATE job_spare_part SET qty = 0, updated_at = CURRENT_TIMESTAMP WHERE id = $1", [s.id]);   // it was issued and fully returned: the history stays
    else await db.query("DELETE FROM job_spare_part WHERE id = $1", [s.id]);
    if (s.scope && s.item) await removeExtraItem(db, s.scope, "parts", s.item);
  }
  return null;
}
// returns undefined when the line is not one of these (the normal estimate rules apply), null when removed, or { error }
async function removeJobItem(db, inv, root, req, line) {
  const key = String(line.spare_key || "");
  let m, r;
  if ((m = /^P(\d+)$/.exec(key))) r = await removeJobPartRows(db, "id = $1 AND job_id = $2", [Number(m[1]), root]);
  else if ((m = /^E(\d+):(.+)$/.exec(key))) {
    r = await removeJobPartRows(db, "extra_scope_id = $1 AND extra_item_id = $2", [Number(m[1]), m[2]]);
    if (!r) await removeExtraItem(db, Number(m[1]), "parts", m[2]);
  } else if ((m = /^E([LQ])(\d+):(.+)$/.exec(key))) {
    if (!(await removeExtraItem(db, Number(m[2]), m[1] === "L" ? "labour" : "quotes", m[3]))) r = { error: "The Extra Job Scope item was not found" };
  } else if ((m = /^Q(\d+)$/.exec(key))) {
    await db.query("DELETE FROM job_spare_quote WHERE id = $1 AND job_id = $2 AND from_invoice", [Number(m[1]), root]);
  } else return undefined;
  if (r) return r;
  const kept = (m = /^P(\d+)$/.exec(key)) && (await db.query("SELECT 1 FROM job_spare_part WHERE id = $1", [Number(m[1])])).rowCount;   // an issued and fully returned line stays in the job: remember the removal so it does not come back
  if (kept && line.line_key) await db.query("INSERT INTO invoice_line_removed (invoice_id, line_key, description, amount, reason, removed_by) VALUES ($1, $2, $3, $4, $5, $6) ON CONFLICT (invoice_id, line_key) DO NOTHING", [inv.id, line.line_key, line.description, line.amount, line.reason || "Removed in the Extra work window", currentUserId(req)]);
  await db.query("DELETE FROM invoice_line WHERE id = $1 AND invoice_id = $2", [line.id, inv.id]);
  await refreshJobLines(db, inv, root);
  if (/^(P[0-9]+|Q[0-9]+|E[0-9]+:.+)$/.test(key)) await noteParts(db, root, line.description, `Removed ${line.description}`);
  await audit(db, inv.id, req, "ITEM_REMOVE", `${line.reason ? "Estimate item" : "Item"} removed: ${line.description} (Rs. ${fmtMoney(line.amount)})${line.reason ? `. Reason: ${line.reason}` : ""}`, { description: line.description, amount: line.amount, spareKey: key, reason: line.reason || null });
  return null;
}

// POST /jobs/:id/quotes  { description, photoUrl?, qty }   a THIRD PARTY item: Inventory is asked for a price (Inventory > Quotes); the item is on the invoice when the price comes
router.post("/jobs/:id/quotes", authenticateToken, (req, res) => withInvoice(req, res, async (db, inv, root) => {
  if (inv.sale || !root) return { error: "Only a job invoice can have third party items" };
  { const e = openError(inv); if (e) return { error: e }; }
  if (req.body?.extraWork !== true) { const d = await denied(req, "edit", "add invoice items"); if (d) return d; }
  const description = clean(req.body?.description)?.slice(0, 1000), photo = clean(req.body?.photoUrl)?.slice(0, 500) || null, qty = Math.round(Number(req.body?.qty ?? 1));
  if (!description || description.length < 2) return { error: "Describe the item" };
  if (!(qty >= 1 && qty <= 9999)) return { error: "Invalid quantity" };
  await db.query("INSERT INTO job_spare_quote (job_id, photo_url, description, status, created_by, from_invoice, qty, added_from_job) VALUES ($1, $2, $3, 'SENT', $4, true, $5, $6)", [root, photo, description, currentUserId(req), qty, addedFromJob(req, root)]);
  await db.query("INSERT INTO job_spare_parts (job_id, saved_by) VALUES ($1, $2) ON CONFLICT (job_id) DO NOTHING", [root, currentUserId(req)]);
  await noteParts(db, root, description, `Third party quotation requested: ${description} x ${qty}`);
  await audit(db, inv.id, req, "ITEM_ADD", `Third party item requested: ${description} x ${qty}`, { description, qty, thirdParty: true });
  return null;
}));
// DELETE /jobs/:id/quotes/:qid   cancels a third party request that has no price yet
router.delete("/jobs/:id/quotes/:qid", authenticateToken, (req, res) => withInvoice(req, res, async (db, inv, root) => {
  if (inv.sale || !root) return { error: "Only a job invoice can have third party items" };
  { const e = openError(inv); if (e) return { error: e }; }
  { const d = await denied(req, "edit", "remove invoice items"); if (d) return d; }   // also from the Extra Job Scope window: the privilege "Add / remove invoice items and change the VAT"
  const qid = toInt(req.params.qid);
  if (!Number.isInteger(qid)) return { error: "Invalid item" };
  const r = await db.query("DELETE FROM job_spare_quote WHERE id = $1 AND job_id = $2 AND from_invoice AND status <> 'QUOTED' RETURNING description", [qid, root]);
  if (!r.rowCount) return { error: "This request already has a price. Remove it from the items list." };
  await noteParts(db, root, r.rows[0].description, `Third party request cancelled: ${r.rows[0].description}`);
  await audit(db, inv.id, req, "ITEM_REMOVE", `Third party request cancelled: ${r.rows[0].description}`, { thirdParty: true });
  return null;
}));

// The invoice lines of a job are rebuilt in the background when the job changes (new ids): a screen that still holds the old id sends a hint (spare key / description) and the line is found again
async function resolveLineId(db, invId, lid, hint) {
  if ((await db.query("SELECT 1 FROM invoice_line WHERE id = $1 AND invoice_id = $2", [lid, invId])).rowCount) return lid;
  const key = clean(hint?.key)?.slice(0, 60), desc = clean(hint?.description)?.slice(0, 300), kind = clean(hint?.kind)?.slice(0, 20);
  let r = null;
  if (key) r = await db.query("SELECT id FROM invoice_line WHERE invoice_id = $1 AND spare_key = $2 ORDER BY id LIMIT 1", [invId, key]);
  if ((!r || !r.rowCount) && desc) r = await db.query("SELECT id FROM invoice_line WHERE invoice_id = $1 AND description = $2 AND ($3::text IS NULL OR kind = $3) ORDER BY id LIMIT 1", [invId, desc, kind || null]);
  return r && r.rowCount ? r.rows[0].id : lid;
}
const LINE_GONE = "This item was just refreshed or already removed. The list has been reloaded: please check it and try again.";

// PUT /jobs/:id/lines/:lid/adjust  { percent }   the price adjustment (%) of ONE item (empty = the job's %)
router.put("/jobs/:id/lines/:lid/adjust", authenticateToken, (req, res) => withInvoice(req, res, async (db, inv, root) => {
  if (inv.sale || !root) return { error: "Only the items of a job invoice can be changed here" };
  { const e = openError(inv); if (e) return { error: e }; }
  if (req.body?.extraWork !== true) { const d = await denied(req, "edit", "change the price adjustment"); if (d) return d; }
  let lid = toInt(req.params.lid);
  const pct = pctIn(req.body?.percent);
  if (!Number.isInteger(lid)) return { error: "Invalid line" };
  lid = await resolveLineId(db, inv.id, lid, req.body?.hint);
  if (Number.isNaN(pct)) return { error: "Enter a valid percentage" };
  const line = (await db.query("SELECT id, source, kind, description, spare_key AS \"spareKey\" FROM invoice_line WHERE id = $1 AND invoice_id = $2 FOR UPDATE", [lid, inv.id])).rows[0];
  if (!line) return { error: LINE_GONE };
  const t = await adjustTarget(db, root, inv.id, line, await jobPcts(db, root));
  if (!t) return { error: "The price adjustment of this item cannot be changed here" };
  if (t.table === "spare") await db.query("UPDATE job_spare_part SET markup_percent = $2, updated_at = CURRENT_TIMESTAMP WHERE id = $1", [t.id, pct]);
  else if (t.table === "repair") await db.query("UPDATE job_repair_item SET markup_percent = $2 WHERE id = $1", [t.id, pct]);
  else if (t.table === "mline") {
    const base = (await db.query("SELECT COALESCE(base_unit, unit_price)::float AS b FROM invoice_line WHERE id = $1", [t.id])).rows[0].b;
    const u = Math.round(base * (100 + (pct === null ? t.def : pct))) / 100;
    await db.query("UPDATE invoice_line SET base_unit = $2, own_markup = $3, unit_price = $4, amount = ROUND(qty * $4::numeric, 2) WHERE id = $1", [t.id, base, pct, u]);
  } else {
    const row = (await db.query("SELECT data FROM job_extra_scope WHERE id = $1 FOR UPDATE", [t.id])).rows[0];
    const d = row.data || {};
    d[t.list] = (d[t.list] || []).map((x) => (String(x.id) === String(t.item) ? (pct === null ? (({ markupPercent, ...rest }) => rest)(x) : { ...x, markupPercent: pct }) : x));
    await db.query("UPDATE job_extra_scope SET data = $2::jsonb WHERE id = $1", [t.id, JSON.stringify(d)]);
  }
  await refreshJobLines(db, inv, root);
  await audit(db, inv.id, req, "ITEM_ADJUST", `Price adjustment: ${line.description} ${t.own ?? t.def}% -> ${pct === null ? `${t.def}% (job %)` : `${pct}%`}`, { lineId: lid, from: t.own, to: pct });
  return null;
}));

// PUT /jobs/:id/adjust  { repairPct, sparePct }   the price adjustment of the whole job (repairs / spare parts + third party); the Extra Job Scopes follow it, an item with its own % keeps it
router.put("/jobs/:id/adjust", authenticateToken, (req, res) => withInvoice(req, res, async (db, inv, root) => {
  if (inv.sale || !root) return { error: "Only the items of a job invoice can be changed here" };
  { const e = openError(inv); if (e) return { error: e }; }
  if (req.body?.extraWork !== true) { const d = await denied(req, "edit", "change the price adjustment"); if (d) return d; }
  const rp = pctIn(req.body?.repairPct), sp = pctIn(req.body?.sparePct);
  if (rp === null || sp === null || Number.isNaN(rp) || Number.isNaN(sp)) return { error: "Enter a valid percentage (0 for none)" };
  await db.query("UPDATE job SET price_markup_percent = $2, spare_markup_percent = $3 WHERE id = $1", [root, rp, sp]);
  const scopes = (await db.query("SELECT id, data FROM job_extra_scope WHERE job_id = $1 FOR UPDATE", [root])).rows;
  for (const sc of scopes) { const d = sc.data || {}; d.markupPercent = rp; d.sparePercent = sp; await db.query("UPDATE job_extra_scope SET data = $2::jsonb WHERE id = $1", [sc.id, JSON.stringify(d)]); }
  await db.query(`UPDATE invoice_line SET base_unit = COALESCE(base_unit, unit_price), unit_price = ROUND(COALESCE(base_unit, unit_price) * (100 + $2::numeric) / 100, 2),
                         amount = ROUND(qty * ROUND(COALESCE(base_unit, unit_price) * (100 + $2::numeric) / 100, 2), 2)
                   WHERE invoice_id = $1 AND source = 'MANUAL' AND extra_work AND part_id IS NULL AND kind IN ('LABOUR', 'OTHER') AND own_markup IS NULL`, [inv.id, rp]);   // Extra Job Scope repairs follow the job's repair %
  await refreshJobLines(db, inv, root);
  await audit(db, inv.id, req, "ITEM_ADJUST", `Price adjustment of the job: repairs ${rp}%, spare parts ${sp}%`, { repairPct: rp, sparePct: sp });
  return null;
}));

// PUT /jobs/:id/lines/:lid/qty  { qty }   the quantity of an item of an open job invoice
router.put("/jobs/:id/lines/:lid/qty", authenticateToken, (req, res) => withInvoice(req, res, async (db, inv, root) => {
  if (inv.sale || !root) return { error: "Only the items of a job invoice can be changed here" };
  { const e = openError(inv); if (e) return { error: e }; }
  if (req.body?.extraWork !== true) { const d = await denied(req, "edit", "change invoice items"); if (d) return d; }   // extraWork: the Extra work window (any user who may do extra work on the job)
  let lid = toInt(req.params.lid);
  const qty = Number(req.body?.qty);
  if (!Number.isInteger(lid)) return { error: "Invalid line" };
  lid = await resolveLineId(db, inv.id, lid, req.body?.hint);
  if (!(qty > 0 && qty <= 9999)) return { error: "Enter a valid quantity" };
  const reason = String(req.body?.reason || "").replace(/\s+/g, " ").trim().slice(0, 200);   // why the quantity was changed (e.g. only part of it was issued), kept in the audit trail
  const l = (await db.query("SELECT id, source, kind, description, qty::float AS qty, unit_price::float AS unit, part_id AS \"partId\", spare_key AS key FROM invoice_line WHERE id = $1 AND invoice_id = $2 FOR UPDATE", [lid, inv.id])).rows[0];
  if (!l) return { error: LINE_GONE };
  if (Math.abs(l.qty - qty) < 0.0001) return null;
  if (l.source === "MANUAL") {
    if (l.partId) return { error: "This item is already issued from inventory. Return it to stock first (Inventory > Return to stock) to change it." };
    await db.query("UPDATE invoice_line SET qty = $2, amount = ROUND($2::numeric * unit_price, 2) WHERE id = $1", [lid, qty]);
  } else {
    const key = String(l.key || "");
    let m, r = null;
    if ((m = /^P(\d+)$/.exec(key))) r = await setJobPartQty(db, "id = $1 AND job_id = $2", [Number(m[1]), root], qty);
    else if ((m = /^Q(\d+)$/.exec(key))) {
      if (!Number.isInteger(qty)) r = { error: "The quantity of a third party item must be a whole number" };
      else await db.query("UPDATE job_spare_quote SET qty = $2 WHERE id = $1 AND job_id = $3 AND from_invoice", [Number(m[1]), qty, root]);
    } else if ((m = /^E(\d+):(.+)$/.exec(key))) {
      r = await setJobPartQty(db, "extra_scope_id = $1 AND extra_item_id = $2", [Number(m[1]), m[2]], qty);
      if (!r) await setExtraItemQty(db, Number(m[1]), "parts", m[2], qty);
    } else if ((m = /^E([LQ])(\d+):(.+)$/.exec(key))) {
      if (!(await setExtraItemQty(db, Number(m[2]), m[1] === "L" ? "labour" : "quotes", m[3], qty))) r = { error: "The Extra Job Scope item was not found" };
    } else if (l.source === "APPROVAL" && l.kind === "LABOUR") {          // a repair of the approved estimate: the repair item of the job (the unit price stays, the amount follows the quantity)
      const it = Number.isInteger(qty) ? await repairItemFor(db, root, inv.id, l) : null;
      if (!Number.isInteger(qty)) r = { error: "The quantity of a repair must be a whole number" };
      else if (!it) r = { error: "The repair item of this line was not found" };
      else await db.query("UPDATE job_repair_item SET unit_price = COALESCE(unit_price, amount / GREATEST(COALESCE(qty, 1), 1)), qty = $2::integer, amount = $3::numeric * COALESCE(unit_price, amount / GREATEST(COALESCE(qty, 1), 1)) WHERE id = $1", [it.id, qty, qty]);
    } else return { error: "The quantity of this item cannot be changed here" };
    if (r) return r;
    await refreshJobLines(db, inv, root);
  }
  if (/^(P[0-9]+|E[0-9]+:.+)$/.test(String(l.key || ""))) await noteParts(db, root, l.description, `Quantity of ${l.description}: ${l.qty} -> ${qty}${reason ? ` (${reason})` : ""}`);
  await audit(db, inv.id, req, "ITEM_QTY", `Quantity changed: ${l.description} ${l.qty} -> ${qty}${reason ? ` (${reason})` : ""}`, { lineId: lid, from: l.qty, to: qty, ...(reason ? { reason } : {}) });
  return null;
}));

// Departments whose Extra Job Scope items need the customer's approval BEFORE Inventory is asked (the window of the job being worked on decides)
const APPROVAL_DEPT = /wash/i;
async function needsCustomerApproval(db, req) {
  const r = parseRef(req.params.id);
  if (!r || !r.job) return false;
  try { return APPROVAL_DEPT.test((await db.query("SELECT d.name FROM job j JOIN department d ON d.id = j.department_id WHERE j.id = $1", [r.job])).rows[0]?.name || ""); }
  catch (_) { return false; }
}
// POST /jobs/:id/pending-items/:pid/approve   the customer approved: the item is ordered from Inventory and goes on the invoice
router.post("/jobs/:id/pending-items/:pid/approve", authenticateToken, (req, res) => withInvoice(req, res, async (db, inv, root) => {
  if (inv.sale || !root) return { error: "Only a job invoice has Extra Job Scope items" };
  { const e = openError(inv); if (e) return { error: e }; }
  if (req.body?.extraWork !== true) { const d = await denied(req, "edit", "change invoice items"); if (d) return d; }
  const pid = toInt(req.params.pid);
  if (!Number.isInteger(pid)) return { error: "Invalid item" };
  const row = (await db.query("DELETE FROM extra_item_approval WHERE id = $1 AND job_id = $2 RETURNING part_id, kind, name, description, qty::float AS qty, unit_price::float AS price, from_job", [pid, root])).rows[0];
  if (!row) return { error: "This item was already approved or removed. Refresh the window." };
  if (row.part_id) {
    const e = await orderPartToJob(db, inv, root, req, row.part_id, row.qty, row.price);
    if (e) return e;        // the DELETE is rolled back with the transaction
  } else {
    const n = (await db.query("SELECT COALESCE(MAX(sort_order), 0) + 1 AS n FROM invoice_line WHERE invoice_id = $1 AND source = 'MANUAL'", [inv.id])).rows[0].n;
    const mk = (await jobPcts(db, root)).repair, uAdj = Math.round(row.price * (100 + mk)) / 100;   // the job's repair price margin
    await db.query("INSERT INTO invoice_line (invoice_id, source, kind, description, qty, unit_price, amount, sort_order, added_from_job, extra_work, base_unit) VALUES ($1, 'MANUAL', $2, $3, $4, $5, $6, $7, $8, true, $9)",
      [inv.id, row.kind === "LABOUR" ? "LABOUR" : "OTHER", row.description || row.name, row.qty, uAdj, r2(row.qty * uAdj), 2000 + Number(n), row.from_job || null, row.price]);
    await audit(db, inv.id, req, "ITEM_ADD", `Item approved by the customer: ${row.description || row.name} x ${row.qty} @ Rs. ${fmtMoney(row.price)}${mk ? ` (+${mk}% = Rs. ${fmtMoney(uAdj)})` : ""}`, { description: row.description || row.name, qty: row.qty, unit: row.price, markupPercent: mk || undefined });
  }
  await refreshJobLines(db, inv, root);
  const workJob = parseRef(req.params.id)?.job || root, label = `${row.name} x ${row.qty}`;
  return { after: async () => {      // after the commit: the bay team and (spare parts) Inventory are told now
    const job = (await pool.query("SELECT id, job_no AS \"jobNo\", reg_no AS \"regNo\" FROM job WHERE id = $1", [workJob])).rows[0];
    if (job) await notifyBayTeam(job, [label]);
    if (row.part_id) {
      const got = (await pool.query("DELETE FROM extra_parts_pending WHERE job_id = $1 RETURNING items", [root])).rows[0];
      const lines = collapsePending(got?.items);
      const rj = root === workJob ? job : (await pool.query("SELECT id, job_no AS \"jobNo\", reg_no AS \"regNo\" FROM job WHERE id = $1", [root])).rows[0];
      if (lines.length && rj) await notifyInventory(rj, lines);
    }
  } };
}));
// DELETE /jobs/:id/pending-items/:pid   the customer did not approve: the item is dropped
router.delete("/jobs/:id/pending-items/:pid", authenticateToken, (req, res) => withInvoice(req, res, async (db, inv, root) => {
  if (inv.sale || !root) return { error: "Only a job invoice has Extra Job Scope items" };
  { const d = await denied(req, "edit", "remove invoice items"); if (d) return d; }   // also from the Extra Job Scope window: the privilege "Add / remove invoice items and change the VAT"
  const pid = toInt(req.params.pid);
  if (!Number.isInteger(pid)) return { error: "Invalid item" };
  const row = (await db.query("DELETE FROM extra_item_approval WHERE id = $1 AND job_id = $2 RETURNING name, qty::float AS qty", [pid, root])).rows[0];
  if (!row) return { error: "This item was already approved or removed. Refresh the window." };
  await audit(db, inv.id, req, "ITEM_REMOVE", `Item not approved by the customer: ${row.name} x ${row.qty}`, { awaitingApproval: true });
  return null;
}));

// POST /jobs/:id/lines  { description, qty, unitPrice, partId?, kind? }   (a manual line; an inventory item of a JOB invoice is an order for Inventory)
router.post("/jobs/:id/lines", authenticateToken, (req, res) => withInvoice(req, res, async (db, inv, root) => {
  if (inv.status === "CANCELLED") return { error: "The invoice is cancelled" };
  if (inv.status === "PAID") return { error: "The invoice is paid in full and locked. Void the payment first to change it." };
  if (inv.returned > 0) return { error: "This invoice has returned items and can no longer be edited" };
  if (req.body?.extraWork !== true || inv.sale) { const d = await denied(req, "edit", "add or remove invoice items"); if (d) return d; }   // extraWork: adding from the Extra work window
  const partId = req.body?.partId ? toInt(req.body.partId) : null;      // an inventory item (counter sale or job invoice): the stock goes down (an empty value is NOT item 0)
  let description = clean(req.body?.description)?.slice(0, 300), unitIn = req.body?.unitPrice;
  const qty = Number(req.body?.qty ?? 1);
  if (!(qty > 0 && qty <= 9999)) return { error: "Invalid quantity" };
  if (Number.isInteger(partId)) {
    const p = (await db.query("SELECT name, brand, price::float AS price FROM spare_part WHERE id = $1 AND is_active", [partId])).rows[0];
    if (!p) return { error: "Item not found" };
    description = description || [p.name, p.brand].filter(Boolean).join(" - ").slice(0, 300);
    if (unitIn === undefined || unitIn === null || unitIn === "") unitIn = p.price;
  }
  if (Number.isInteger(partId) && !inv.sale && root && req.body?.extraWork === true && await needsCustomerApproval(db, req)) {
    // Wash: the item waits for the customer's approval; nothing is ordered from Inventory and nothing is charged until it is approved
    const e = openError(inv); if (e) return { error: e };
    const p = (await db.query("SELECT id, name, brand, price::float AS price FROM spare_part WHERE id = $1 AND is_active", [partId])).rows[0];
    if (!p) return { error: "Item not found" };
    const unit = unitIn === undefined || unitIn === null || unitIn === "" ? p.price : money(unitIn);
    if (Number.isNaN(unit) || !(unit > 0)) return { error: "Enter the price" };
    await db.query("INSERT INTO extra_item_approval (job_id, from_job, part_id, name, brand, qty, unit_price, created_by) VALUES ($1, $2, $3, $4, $5, $6, $7, $8)", [root, addedFromJob(req, root), p.id, p.name, p.brand, qty, unit, currentUserId(req)]);
    await audit(db, inv.id, req, "ITEM_ADD", `Item waiting for the customer's approval: ${p.name} x ${qty} @ Rs. ${fmtMoney(unit)}`, { partId: p.id, qty, unit, awaitingApproval: true });
    return { extra: { pendingApproval: true } };
  }
  if (Number.isInteger(partId) && !inv.sale && root) {          // job invoice: the item is ordered from Inventory (issued later), the line comes back from the job's spare parts
    const e = await orderPartToJob(db, inv, root, req, partId, qty, req.body?.unitPrice);
    db.mark?.("order");
    if (e) return e;
    await refreshJobLines(db, inv, root);
    db.mark?.("refreshLines");
    return null;
  }
  const unit = money(unitIn);
  if (!description) return { error: "Enter the description" };
  if (Number.isNaN(unit) || !(unit > 0)) return { error: "Enter the price" };
  if (!Number.isInteger(partId) && !inv.sale && root && req.body?.extraWork === true && await needsCustomerApproval(db, req)) {
    // Wash: a repair / other item of the Extra Job Scope waits for the customer's approval too
    const e = openError(inv); if (e) return { error: e };
    const kind = req.body?.kind === "LABOUR" ? "LABOUR" : "OTHER";
    await db.query("INSERT INTO extra_item_approval (job_id, from_job, part_id, name, kind, description, qty, unit_price, created_by) VALUES ($1, $2, NULL, $3, $4, $3, $5, $6, $7)", [root, addedFromJob(req, root), description, kind, qty, unit, currentUserId(req)]);
    await audit(db, inv.id, req, "ITEM_ADD", `Item waiting for the customer's approval: ${description} x ${qty} @ Rs. ${fmtMoney(unit)}`, { description, qty, unit, awaitingApproval: true });
    return { extra: { pendingApproval: true } };
  }
  let loc = null;
  if (Number.isInteger(partId)) loc = await stockOut(db, { partId, qty, invoiceNo: inv.no, userId: currentUserId(req), note: inv.sale ? "Counter sale" : "Job invoice item", jobId: inv.sale ? null : root });
  const n = (await db.query("SELECT COALESCE(MAX(sort_order), 0) + 1 AS n FROM invoice_line WHERE invoice_id = $1 AND source = 'MANUAL'", [inv.id])).rows[0].n;
  // a repair / other item typed in the Extra Job Scope window gets the job's repair price margin (Price adjustment), like the approved repairs
  const mk = !Number.isInteger(partId) && req.body?.extraWork === true && !inv.sale && root ? (await jobPcts(db, root)).repair : 0;
  const uAdj = mk ? Math.round(unit * (100 + mk)) / 100 : unit;
  await db.query("INSERT INTO invoice_line (invoice_id, source, kind, description, qty, unit_price, amount, sort_order, part_id, stock_loc, added_from_job, extra_work, base_unit) VALUES ($1, 'MANUAL', $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12)",
    [inv.id, Number.isInteger(partId) ? "PART" : (req.body?.kind === "LABOUR" ? "LABOUR" : "OTHER"), description, qty, uAdj, r2(qty * uAdj), 2000 + Number(n), Number.isInteger(partId) ? partId : null, loc, inv.sale ? null : addedFromJob(req, root), req.body?.extraWork === true && !inv.sale, !Number.isInteger(partId) && req.body?.extraWork === true && !inv.sale ? unit : null]);
  await audit(db, inv.id, req, "ITEM_ADD", `Item added: ${description} x ${qty} @ Rs. ${fmtMoney(unit)}${mk ? ` (+${mk}% = Rs. ${fmtMoney(uAdj)})` : ""}`, { description, qty, unit, partId: Number.isInteger(partId) ? partId : null, markupPercent: mk || undefined });
  return null;
}));
 
// DELETE /jobs/:id/lines/:lid   (manual lines only; an inventory item of a counter sale goes back to the stock)
router.delete("/jobs/:id/lines/:lid", authenticateToken, (req, res) => withInvoice(req, res, async (db, inv, root) => {
  if (inv.status === "CANCELLED") return { error: "The invoice is cancelled" };
  if (inv.status === "PAID") return { error: "The invoice is paid in full and locked. Void the payment first to change it." };
  if (inv.returned > 0) return { error: "This invoice has returned items and can no longer be edited" };
  const ew = req.body?.extraWork === true && !inv.sale && Boolean(root);   // extraWork: removing from the Extra work window
  { const d = await denied(req, "edit", "remove invoice items"); if (d) return d; }   // also from the Extra Job Scope window: the privilege "Add / remove invoice items and change the VAT"
  let lid = toInt(req.params.lid);
  if (!Number.isInteger(lid)) return { error: "Invalid line" };
  lid = await resolveLineId(db, inv.id, lid, req.body?.hint);
  if (!(await db.query("SELECT 1 FROM invoice_line WHERE id = $1 AND invoice_id = $2", [lid, inv.id])).rowCount) return { error: LINE_GONE };
  if (ew) {
    const one = (await db.query("SELECT id, source, line_key, description, amount::float AS amount, spare_key FROM invoice_line WHERE id = $1 AND invoice_id = $2 AND source <> 'MANUAL' FOR UPDATE", [lid, inv.id])).rows[0];
    if (one) {
      if (one.source === "APPROVAL" && /^(P[0-9]+|E[0-9]+:.+)$/.test(one.spare_key || "")) {       // a spare part of the approved estimate: the reason is required
        const why = clean(req.body?.reason)?.slice(0, 300);
        if (!why || why.length < 3) return { error: "Enter the reason for removing this item" };
        one.reason = why;
      } const x = await removeJobItem(db, inv, root, req, one); if (x !== undefined) return x; }
  }
  // a line of the approved estimate (repair price, part, quotation, extra scope) can be removed too: it is remembered, so it does not come back when the invoice is refreshed from the estimate
  const est = (await db.query("SELECT id, source, kind, line_key AS k, description, amount::float AS amount, spare_key FROM invoice_line WHERE id = $1 AND invoice_id = $2 AND source <> 'MANUAL'", [lid, inv.id])).rows[0];
  if (est) {
    { const m = /^P(\d+)$/.exec(est.spare_key || ""); if (m && !inv.sale && ((await db.query("SELECT 1 FROM job_spare_part WHERE id = $1 AND issued_qty - returned_qty > 0", [Number(m[1])]).catch(() => ({ rowCount: 0 }))).rowCount)) return { error: "This spare part is already issued from inventory. Return it to stock first (Inventory > Return to stock) to remove it." }; }
    // needs its own permission and a reason
    if (!(await permsOf(req)).removeEstimate) return { error: "You are not allowed to remove an item of the approved estimate", status: 403 };
    const reason = clean(req.body?.reason)?.slice(0, 300);
    if (!reason || reason.length < 3) return { error: "Enter the reason for removing this item" };
    if (est.k) await db.query("INSERT INTO invoice_line_removed (invoice_id, line_key, description, amount, reason, removed_by) VALUES ($1, $2, $3, $4, $5, $6) ON CONFLICT (invoice_id, line_key) DO NOTHING", [inv.id, est.k, est.description, est.amount, reason, currentUserId(req)]);
    // a repair (labour) line of the estimate: the repair item of the job is marked too, so the Bay board does not show it any more (restoring the items brings it back)
    if (est.source === "APPROVAL" && est.kind === "LABOUR" && !est.spare_key) { const it = await repairItemFor(db, root, inv.id, est).catch(() => null); if (it) await db.query("UPDATE job_repair_item SET invoice_removed = true WHERE id = $1", [it.id]); }
    await db.query("DELETE FROM invoice_line WHERE id = $1 AND invoice_id = $2", [lid, inv.id]);
    await audit(db, inv.id, req, "ITEM_REMOVE", `Estimate item removed: ${est.description} (Rs. ${fmtMoney(est.amount)}). Reason: ${reason}`, { description: est.description, amount: est.amount, reason, fromEstimate: true });
    return null;
  }
  if (!inv.sale && (await db.query("SELECT 1 FROM invoice_line WHERE id = $1 AND invoice_id = $2 AND source = 'MANUAL' AND part_id IS NOT NULL", [lid, inv.id])).rowCount) return { error: "This item is already issued from inventory. Return it to stock first (Inventory > Return to stock) to remove it." };
  const r = await db.query("DELETE FROM invoice_line WHERE id = $1 AND invoice_id = $2 AND source = 'MANUAL' RETURNING part_id, qty::float AS qty, stock_loc, description, amount::float AS amount", [lid, inv.id]);
  if (!r.rowCount) {
    const x = (await db.query("SELECT source, kind, spare_key, description FROM invoice_line WHERE id = $1 AND invoice_id = $2", [lid, inv.id])).rows[0];
    console.error("invoice line not removed:", { lid, hint: req.body?.hint, found: x });
    return { error: x ? `This item cannot be removed here (${x.source} / ${x.kind}).` : LINE_GONE };
  }
  const l = r.rows[0];
  await audit(db, inv.id, req, "ITEM_REMOVE", `Item removed: ${l.description} x ${l.qty} (Rs. ${fmtMoney(l.amount)})`, { description: l.description, qty: l.qty, amount: l.amount });
  if (l.part_id) await stockBack(db, { partId: l.part_id, qty: l.qty, locationId: l.stock_loc, invoiceNo: inv.no, userId: currentUserId(req), note: inv.sale ? "Counter sale line removed" : "Job invoice item removed", jobId: inv.sale ? null : root });
  return null;
}));
 
// POST /jobs/:id/lines/restore  -> the removed estimate items come back (the invoice is rebuilt from the approved estimate)
router.post("/jobs/:id/lines/restore", authenticateToken, (req, res) => withInvoice(req, res, async (db, inv, root) => {
  if (inv.sale || !root) return { error: "Only the invoice of a job has estimate items" };
  if (!(await permsOf(req)).removeEstimate) return { error: "You are not allowed to restore the items of the approved estimate", status: 403 };
  if (inv.status === "CANCELLED") return { error: "The invoice is cancelled" };
  if (inv.status === "PAID") return { error: "The invoice is paid in full and locked. Void the payment first to change it." };
  if (inv.returned > 0) return { error: "This invoice has returned items and can no longer be edited" };
  { const d = await denied(req, "edit", "add or remove invoice items"); if (d) return d; }
  const n = (await db.query("DELETE FROM invoice_line_removed WHERE invoice_id = $1", [inv.id])).rowCount;
  if (!n) return { error: "Nothing was removed" };
  await db.query("UPDATE job_repair_item SET invoice_removed = false WHERE job_id = $1 AND invoice_removed", [root]).catch(() => {});
  const paidRows = (await db.query("SELECT COUNT(*)::int AS n FROM invoice_payment WHERE invoice_id = $1 AND voided_at IS NULL", [inv.id])).rows[0].n;
  if (paidRows > 0) return { error: "The invoice has payments. Void them first to bring the removed items back." };
  const [pre, extra] = await Promise.all([approvalLines(pool, root), extraLines(pool, root)]);
  if (pre?.completed) await replaceLines(db, inv.id, "APPROVAL", pre.lines);
  await replaceLines(db, inv.id, "EXTRA", extra);
  await applyLinked(db, inv.id, await linkedLines(pool, await linkedIds(pool, root)));
  await audit(db, inv.id, req, "ITEM_ADD", `${n} removed estimate item(s) restored`, { restored: n });
  return null;
}));

// ---- Inventory > Issue stock to a running job ----
// GET /running-jobs?q=   -> started jobs that are not completed / cancelled (search: job no, reg no, customer)
router.get("/running-jobs", authenticateToken, async (req, res) => {
  const q = String(req.query.q || "").trim().slice(0, 60) || null;
  try {
    const r = await pool.query(
      `SELECT j.id, j.job_no AS "jobNo", j.reg_no AS "regNo", d.name AS department, c.customer_name AS "customerName"
         FROM job j LEFT JOIN department d ON d.id = j.department_id LEFT JOIN customer c ON c.id = j.customer_id
        WHERE j.status = 'IN_PROGRESS' AND ($1::text IS NULL OR j.job_no ILIKE '%' || $1 || '%' OR j.reg_no ILIKE '%' || $1 || '%' OR c.customer_name ILIKE '%' || $1 || '%')
        ORDER BY j.id DESC LIMIT 15`, [q]);
    return res.json(r.rows);
  } catch (e) { console.error("running jobs:", e.code, e.message); return res.status(500).json({ message: "Server error" }); }
});

// GET /issue-departments   -> the departments (Inventory > Issue stock: stock that goes to a department, not to a job)
router.get("/issue-departments", authenticateToken, async (req, res) => {
  try { return res.json((await pool.query("SELECT id, name FROM department WHERE COALESCE(is_active, true) ORDER BY name")).rows); }
  catch (e) { console.error("issue departments:", e.code, e.message); return res.status(500).json({ message: "Server error" }); }
});

// GET /jobs/:id/part-check?partId=   -> is this inventory item already on the job's spare parts list? (lineId + what is still to be issued)
router.get("/jobs/:id/part-check", authenticateToken, async (req, res) => {
  const jobId = toInt(req.params.id), partId = toInt(req.query.partId);
  if (!Number.isInteger(jobId) || !Number.isInteger(partId)) return res.status(400).json({ message: "Invalid request" });
  try {
    const l = (await pool.query(
      `SELECT id AS "lineId", (qty - (issued_qty - returned_qty))::float AS remaining, qty::float AS qty
         FROM job_spare_part WHERE job_id = $1 AND part_id = $2 ORDER BY (qty - (issued_qty - returned_qty) > 0) DESC, id LIMIT 1`, [jobId, partId]).catch(() => ({ rows: [] }))).rows[0] || null;
    const root = await rootJobId(pool, jobId).catch(() => null);
    const inv = root ? (await pool.query("SELECT status FROM invoice WHERE job_id = $1", [root])).rows[0] : null;
    return res.json({ onJob: Boolean(l), lineId: l?.lineId || null, remaining: l ? Math.max(0, l.remaining) : 0, invoiceStatus: inv?.status || null });
  } catch (e) { console.error("part check:", e.code, e.message); return res.status(500).json({ message: "Server error" }); }
});

// GET /jobs/:id/return-check?partId=   -> how much of this inventory item is issued to the job (job spare parts list) and how much was added on the job invoice
router.get("/jobs/:id/return-check", authenticateToken, async (req, res) => {
  const jobId = toInt(req.params.id), partId = toInt(req.query.partId);
  if (!Number.isInteger(jobId) || !Number.isInteger(partId)) return res.status(400).json({ message: "Invalid request" });
  try {
    const listNet = Number((await pool.query("SELECT COALESCE(SUM(issued_qty - returned_qty), 0)::float AS n FROM job_spare_part WHERE job_id = $1 AND part_id = $2 AND issued_qty - returned_qty > 0", [jobId, partId]).catch(() => ({ rows: [{ n: 0 }] }))).rows[0].n) || 0;
    const root = await rootJobId(pool, jobId).catch(() => null);
    const inv = root ? (await pool.query("SELECT id, status FROM invoice WHERE job_id = $1", [root])).rows[0] : null;
    const added = inv ? Number((await pool.query("SELECT COALESCE(SUM(qty), 0)::float AS n FROM invoice_line WHERE invoice_id = $1 AND source = 'MANUAL' AND part_id = $2", [inv.id, partId])).rows[0].n) || 0 : 0;
    return res.json({ listNet, added, total: Math.round((listNet + added) * 100) / 100, invoiceStatus: inv?.status || null });
  } catch (e) { console.error("return check:", e.code, e.message); return res.status(500).json({ message: "Server error" }); }
});

// POST /jobs/:id/return-part  { partId, qty, locationId?, note? }
// An item that Inventory issued to a running job comes back to stock. First from the job's spare parts list (returned qty goes up, so the invoice shows
// "Not issued from inventory" for it again), then from the lines that were added on the invoice (the line is reduced / removed). One transaction.
router.post("/jobs/:id/return-part", authenticateToken, (req, res) => withInvoice(req, res, async (db, inv, root) => {
  if (inv.sale) return { error: "Invalid job" };
  if (inv.status === "CANCELLED") return { error: "The invoice is cancelled" };
  if (inv.status === "PAID") return { error: "The invoice is paid in full and locked. Void the payment first to return the item." };
  if (inv.returned > 0) return { error: "This invoice has returned items and can no longer be edited" };
  { const d = await denied(req, "edit", "add or remove invoice items"); if (d) return d; }
  const jobId = toInt(req.params.id), partId = toInt(req.body?.partId);
  if (!Number.isInteger(jobId) || !Number.isInteger(partId)) return { error: "Invalid request" };
  const job = (await db.query("SELECT job_no AS no, status FROM job WHERE id = $1", [jobId])).rows[0];
  if (!job) return { error: "Job not found" };
  if (job.status !== "IN_PROGRESS") return { error: "This job is not running (completed or cancelled)" };
  const qty = Number(req.body?.qty);
  if (!(qty > 0 && qty <= 9999)) return { error: "Invalid quantity" };
  const note = clean(req.body?.note)?.slice(0, 300) || null;
  const listLines = (await db.query("SELECT id, (issued_qty - returned_qty)::float AS net, issue_location_id AS loc FROM job_spare_part WHERE job_id = $1 AND part_id = $2 AND issued_qty - returned_qty > 0 ORDER BY id FOR UPDATE", [jobId, partId])).rows;
  const addedLines = (await db.query("SELECT id, qty::float AS qty, unit_price::float AS unit, description, stock_loc AS loc FROM invoice_line WHERE invoice_id = $1 AND source = 'MANUAL' AND part_id = $2 ORDER BY id DESC FOR UPDATE", [inv.id, partId])).rows;
  const listTotal = listLines.reduce((x, l) => x + l.net, 0), addedTotal = addedLines.reduce((x, l) => x + l.qty, 0);
  if (qty > listTotal + addedTotal + 0.001) return { error: `Only ${r2(listTotal + addedTotal)} of this item is issued to ${job.no}` };
  let left = qty;
  for (const l of listLines) {                                        // 1. the job's spare parts list
    if (left <= 0.0005) break;
    const take = Math.min(l.net, left); left = r2(left - take);
    await db.query("UPDATE job_spare_part SET returned_qty = returned_qty + $2, updated_at = CURRENT_TIMESTAMP WHERE id = $1", [l.id, take]);
    await stockBack(db, { partId, qty: take, locationId: toInt(req.body?.locationId) || l.loc || null, invoiceNo: job.no, userId: currentUserId(req), note: note || "Returned from the job to stock", jobId });
    await audit(db, inv.id, req, "ITEM_RETURN_STOCK", `Spare part returned to stock from ${job.no}: line #${l.id} x ${take}`, { partId, qty: take, jobId, lineId: l.id });
  }
  for (const l of addedLines) {                                       // 2. what was added on the invoice
    if (left <= 0.0005) break;
    const take = Math.min(l.qty, left); left = r2(left - take);
    if (take >= l.qty - 0.0005) await db.query("DELETE FROM invoice_line WHERE id = $1 AND invoice_id = $2", [l.id, inv.id]);
    else await db.query("UPDATE invoice_line SET qty = qty - $3, amount = $4 WHERE id = $1 AND invoice_id = $2", [l.id, inv.id, take, r2((l.qty - take) * l.unit)]);
    await stockBack(db, { partId, qty: take, locationId: toInt(req.body?.locationId) || l.loc || null, invoiceNo: job.no, userId: currentUserId(req), note: note || "Returned from the job to stock", jobId });
    await audit(db, inv.id, req, "ITEM_REMOVE", `Item returned to stock from ${job.no}: ${l.description} x ${take}${take < l.qty ? ` (line reduced to ${r2(l.qty - take)})` : " (line removed)"}`, { description: l.description, qty: take, partId, jobId });
  }
  return null;
}));

// POST /jobs/:id/issue-part  { partId, qty, locationId?, technician?, note? }
// The item is NOT on the job's spare parts list: the stock goes out to the job AND the item is added to the job invoice (one transaction).
router.post("/jobs/:id/issue-part", authenticateToken, (req, res) => withInvoice(req, res, async (db, inv, root) => {
  if (inv.sale) return { error: "Invalid job" };
  if (inv.status === "CANCELLED") return { error: "The invoice is cancelled" };
  if (inv.status === "PAID") return { error: "The invoice is paid in full and locked. Void the payment first to change it." };
  if (inv.returned > 0) return { error: "This invoice has returned items and can no longer be edited" };
  { const d = await denied(req, "edit", "add or remove invoice items"); if (d) return d; }
  const jobId = toInt(req.params.id), partId = toInt(req.body?.partId);
  if (!Number.isInteger(jobId) || !Number.isInteger(partId)) return { error: "Invalid request" };
  const job = (await db.query("SELECT job_no AS no, status FROM job WHERE id = $1", [jobId])).rows[0];
  if (!job) return { error: "Job not found" };
  if (job.status !== "IN_PROGRESS") return { error: "This job is not running (completed or cancelled)" };
  const qty = Number(req.body?.qty);
  if (!(qty > 0 && qty <= 9999)) return { error: "Invalid quantity" };
  const onJob = (await db.query("SELECT 1 FROM job_spare_part WHERE job_id = $1 AND part_id = $2 AND qty - (issued_qty - returned_qty) > 0", [jobId, partId]).catch(() => ({ rowCount: 0 }))).rowCount;
  if (onJob) return { error: "This item is already on the job's spare parts list. Issue it from there (no need to add it to the invoice)." };
  const p = (await db.query("SELECT name, brand, price::float AS price FROM spare_part WHERE id = $1 AND is_active", [partId])).rows[0];
  if (!p) return { error: "Item not found" };
  const lay = (await db.query("SELECT sell_price::float AS price FROM stock_layer WHERE part_id = $1 AND qty_left > 0 ORDER BY received_at, id LIMIT 1", [partId]).catch(() => ({ rows: [] }))).rows[0];
  const unit = money(lay?.price > 0 ? lay.price : p.price);
  if (Number.isNaN(unit) || !(unit > 0)) return { error: "This item has no selling price. Set the price in Inventory first." };
  const description = [p.name, p.brand].filter(Boolean).join(" - ").slice(0, 300);
  const loc = await stockOut(db, { partId, qty, invoiceNo: job.no, userId: currentUserId(req), note: clean(req.body?.note)?.slice(0, 300) || "Issued to job from Inventory", jobId, locationId: toInt(req.body?.locationId) || null, technician: clean(req.body?.technician)?.slice(0, 80) || null, signature: cleanSig(req.body?.technicianSignature) });
  const n = (await db.query("SELECT COALESCE(MAX(sort_order), 0) + 1 AS n FROM invoice_line WHERE invoice_id = $1 AND source = 'MANUAL'", [inv.id])).rows[0].n;
  await db.query("INSERT INTO invoice_line (invoice_id, source, kind, description, qty, unit_price, amount, sort_order, part_id, stock_loc) VALUES ($1, 'MANUAL', 'PART', $2, $3, $4, $5, $6, $7, $8)",
    [inv.id, description, qty, unit, r2(qty * unit), 2000 + Number(n), partId, loc]);
  await audit(db, inv.id, req, "ITEM_ADD", `Item issued from Inventory to ${job.no} and added: ${description} x ${qty} @ Rs. ${fmtMoney(unit)}`, { description, qty, unit, partId, jobId });
  return null;
}));

// GET /sale-parts?q=   -> inventory items for a counter sale (with the stock that can be sold)
router.get("/sale-parts", authenticateToken, async (req, res) => {
  const q = String(req.query.q || "").trim().slice(0, 60) || null;
  try {
    const r = await pool.query(
      `WITH m AS (
         SELECT p.id, p.name, p.part_no, p.brand, p.quality, p.unit, p.price, p.barcode, p.sku, p.image_url FROM spare_part p
          WHERE p.is_active AND ($1::text IS NULL OR p.name ILIKE '%' || $1 || '%' OR p.part_no ILIKE '%' || $1 || '%' OR p.brand ILIKE '%' || $1 || '%' OR p.sku ILIKE '%' || $1 || '%' OR p.barcode = $1)
          ORDER BY (p.barcode = $1 OR p.part_no = $1 OR p.sku = $1) DESC NULLS LAST, p.name LIMIT 30)
       SELECT m.id, m.name, m.part_no AS "partNo", m.brand, m.quality, m.unit, m.price::float AS price, m.barcode, m.sku, m.image_url AS "imageUrl",
              COALESCE((SELECT SUM(b.qty_on_hand - b.qty_reserved) FROM stock_balance b WHERE b.part_id = m.id), 0)::float AS available,
              -- FIFO selling layers (oldest first): a sale of N pieces is priced layer by layer
              COALESCE((SELECT json_agg(json_build_object('qty', l.qty_left::float, 'price', l.sell_price::float) ORDER BY l.received_at, l.id)
                          FROM stock_layer l WHERE l.part_id = m.id AND l.qty_left > 0), '[]'::json) AS layers
         FROM m ORDER BY m.name`, [q]);
    return res.json(r.rows);
  } catch (e) { console.error("sale parts:", e.code, e.message); return res.status(500).json({ message: "Server error" }); }
});

// GET /sale-services?q=   -> the repair types of every department (parent > child, with the labour price) for a counter sale
router.get("/sale-services", authenticateToken, async (req, res) => {
  const q = String(req.query.q || "").trim().slice(0, 60) || null;
  try {
    const r = await pool.query(
      `SELECT d.name AS department, p.name AS parent, c.id, c.name, c.price::float AS price
       FROM complaint_option_list l
       JOIN department d ON d.id = l.department_id AND d.is_active
       JOIN complaint_option p ON p.list_id = l.id AND p.is_active AND btrim(COALESCE(p.group_name, '')) = ''
       JOIN complaint_option c ON c.list_id = l.id AND c.is_active AND lower(btrim(c.group_name)) = lower(btrim(p.name))
       WHERE l.is_active AND (l.code ILIKE '%\\_TYPE' OR l.title ILIKE '%repair type%' OR l.title ILIKE '%concern type%')
         AND ($1::text IS NULL OR c.name ILIKE '%' || $1 || '%' OR p.name ILIKE '%' || $1 || '%' OR d.name ILIKE '%' || $1 || '%')
       ORDER BY d.name, p.sort_order, p.id, c.sort_order, c.id LIMIT 40`, [q]);
    return res.json(r.rows);
  } catch (e) { console.error("sale services:", e.code, e.message); return res.status(500).json({ message: "Server error" }); }
});

// GET /sale-customers?q=   -> existing customers for a counter sale
router.get("/sale-customers", authenticateToken, async (req, res) => {
  const q = String(req.query.q || "").trim().slice(0, 60);
  if (q.length < 2) return res.json([]);
  const reg = q.toLowerCase().replace(/[\s-]/g, "");           // vehicle numbers are compared without spaces / dashes ("HDS 7732" = "hds-7732")
  try {
    const r = await pool.query(
      `WITH hit AS (
         SELECT c.id FROM customer c
          WHERE c.customer_name ILIKE '%' || $1 || '%' OR c.contact_number ILIKE '%' || $1 || '%' OR c.alt_contact_number ILIKE '%' || $1 || '%'
         UNION
         SELECT v.customer_id FROM customer_vehicle v WHERE length($2) >= 2 AND regexp_replace(lower(v.reg_no), '[\\s-]', '', 'g') LIKE '%' || $2 || '%'
         LIMIT 12)
       SELECT c.id, c.customer_name AS name, COALESCE(NULLIF(c.contact_number, ''), c.alt_contact_number) AS phone,
              (SELECT v.reg_no FROM customer_vehicle v WHERE v.customer_id = c.id AND length($2) >= 2 AND regexp_replace(lower(v.reg_no), '[\\s-]', '', 'g') LIKE '%' || $2 || '%' ORDER BY v.id LIMIT 1) AS "matchedReg",
              COALESCE((SELECT json_agg(x.reg_no) FROM (SELECT v.reg_no FROM customer_vehicle v WHERE v.customer_id = c.id ORDER BY v.id LIMIT 5) x), '[]'::json) AS vehicles
         FROM customer c WHERE c.id IN (SELECT id FROM hit) ORDER BY c.customer_name LIMIT 10`, [q, reg]);
    return res.json(r.rows);
  } catch (e) { console.error("sale customers:", e.code, e.message); return res.status(500).json({ message: "Server error" }); }
});

// creates a counter-sale invoice inside the given transaction: customer + lines (inventory items leave the stock). Used by the sale and by an exchange.
async function createSaleInvoice(client, req, b, input) {
  let name = clean(b.customerName)?.slice(0, 150), phone = clean(b.phone)?.slice(0, 30), cid = b.customerId ? toInt(b.customerId) : NaN;   // no customer picked (walk-in): an empty value must not become id 0
  if (Number.isInteger(cid)) {
    const c = (await client.query("SELECT customer_name AS n, contact_number AS p FROM customer WHERE id = $1", [cid])).rows[0];
    if (!c) throw saleErr(400, "Customer not found");
    name = name || c.n; phone = phone || c.p;
  } else cid = null;
  if (!name) throw saleErr(400, "Enter the customer name");
  const cfg = await invoiceSettings(pool);
  const no = await nextInvoiceNo(client, cfg, Boolean(cfg.vatDefaultOn));
  const ins = await client.query(
    `INSERT INTO invoice (invoice_no, job_id, tax_enabled, tax_percent, tax_inclusive, notes, created_by, sale_customer_id, sale_customer_name, sale_phone, sale_reg_no)
     VALUES ($1, NULL, $2, $3, $10, $4, $5, $6, $7, $8, $9) RETURNING id`,
    [no, cfg.vatDefaultOn, cfg.vatPercent, clean(b.notes)?.slice(0, 1000) || null, currentUserId(req), cid, name, phone || null, clean(b.regNo)?.slice(0, 20)?.toUpperCase() || null, Boolean(cfg.vatInclusive)]);
  const id = ins.rows[0].id;
  let n = 0;
  for (const l of input) {
    n += 1;
    const qty = Number(l.qty ?? 1);
    if (!(qty > 0 && qty <= 9999)) throw saleErr(400, `Item ${n}: invalid quantity`);
    const partId = l.partId ? toInt(l.partId) : NaN;   // repair / custom lines have no part (an empty value must not become 0)
    let description = clean(l.description)?.slice(0, 300), unitIn = l.unitPrice;
    if (Number.isInteger(partId)) {
      const p = (await client.query("SELECT name, brand, price::float AS price FROM spare_part WHERE id = $1 AND is_active", [partId])).rows[0];
      if (!p) throw saleErr(400, `Item ${n}: item not found`);
      description = description || [p.name, p.brand].filter(Boolean).join(" - ").slice(0, 300);
      if (unitIn === undefined || unitIn === null || unitIn === "") unitIn = p.price;
    }
    const unit = money(unitIn);
    if (!description) throw saleErr(400, `Item ${n}: enter the description`);
    if (Number.isNaN(unit) || !(unit > 0)) throw saleErr(400, `Item ${n}: enter the price`);
    let loc = null;
    if (Number.isInteger(partId)) {
      try { loc = await stockOut(client, { partId, qty, invoiceNo: no, userId: currentUserId(req) }); }
      catch (e) { if (e.expose) throw saleErr(400, `${description}: ${e.message}`); throw e; }
    }
    await client.query("INSERT INTO invoice_line (invoice_id, source, kind, description, qty, unit_price, amount, sort_order, part_id, stock_loc) VALUES ($1, 'MANUAL', $2, $3, $4, $5, $6, $7, $8, $9)",
      [id, Number.isInteger(partId) ? "PART" : "OTHER", description, qty, unit, r2(qty * unit), 2000 + n, Number.isInteger(partId) ? partId : null, loc]);
  }
  await recalc(client, id);
  await audit(client, id, req, "CREATE", `Counter sale created (${input.length} item${input.length > 1 ? "s" : ""})${b.notes && String(b.notes).startsWith("Exchange for") ? `: ${clean(b.notes)}` : ""}`, null);
  return { id, no };
}

// POST /sale  { customerId?, customerName?, phone?, regNo?, notes?, lines: [{ partId?, description?, qty, unitPrice? }] }
//   -> a counter-sale invoice (no job). Inventory items leave the stock; the invoice then opens like any other (discount, VAT, payments).
router.post("/sale", authenticateToken, async (req, res) => {
  const b = req.body || {};
  const input = Array.isArray(b.lines) ? b.lines : [];
  if (!input.length) return res.status(400).json({ message: "Add at least one item" });
  if (input.length > 100) return res.status(400).json({ message: "Too many items" });
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const { id, no } = await createSaleInvoice(client, req, b, input);
    await client.query("COMMIT");
    return res.status(201).json({ id, ref: `s${id}`, invoiceNo: no });
  } catch (e) {
    try { await client.query("ROLLBACK"); } catch (_) { /* ignore */ }
    if (e.expose) return res.status(e.status || 400).json({ message: e.message });
    console.error("create sale invoice:", e.code, e.message);
    return res.status(500).json({ message: "Server error" });
  } finally { client.release(); }
});

// ---------- Sales return / exchange (counter sales) ----------
const RETURN_REASONS = ["Wrong part", "Defective", "Customer changed mind", "Other"];
const RETURN_DAYS = Number(process.env.RETURN_DAYS ?? 14);          // 0 = no limit
async function stockReturned(db, { partId, qty, locationId, refNo, userId }) {
  const inv = loadSibling(["inventory.routes", "inventory", "Inventory"]);
  const loc = locationId || (await db.query("SELECT id FROM stock_location WHERE is_active ORDER BY id LIMIT 1")).rows[0]?.id;
  if (loc) await inv.postMovement(db, { partId, locationId: loc, type: "RETURN", qty, refNo, note: "Sales return", userId });
}

// POST /jobs/:id/returns  { kind: "RETURN" | "EXCHANGE", reason, note?, override?, lines: [{ lineId, qty, restock? }], refundMethod?, newLines?: [{ partId?, description?, qty, unitPrice? }] }
//   The invoice itself is not edited: a return document (RET-00001) is saved, the invoice total goes down by the value of the returned items
//   (item discount, invoice discount and VAT are returned in proportion), the stock comes back (or is written off as damaged), and the money
//   that was already paid for them is refunded - or, for an exchange, moved to a new invoice that holds the new items.
router.post("/jobs/:id/returns", authenticateToken, (req, res) => withInvoice(req, res, async (db, inv) => {
  { const d = await denied(req, "return", "accept returns or exchanges"); if (d) return d; }
  if (!inv.sale) return { error: "Returns are only for counter sales" };
  if (inv.status === "CANCELLED") return { error: "The invoice is cancelled" };
  if (!(inv.paid > 0)) return { error: "Nothing has been paid on this invoice. Remove the item from the invoice instead" };   // a return is for items the customer has paid for
  const b = req.body || {};
  const kind = b.kind === "EXCHANGE" ? "EXCHANGE" : "RETURN";
  const reason = RETURN_REASONS.includes(b.reason) ? b.reason : null;
  if (!reason) return { error: "Select the reason for the return" };
  const want = Array.isArray(b.lines) ? b.lines.filter((l) => Number(l?.qty) > 0) : [];
  if (!want.length) return { error: "Select the items that are returned" };
  // the return window
  const ageDays = (Date.now() - new Date(inv.createdAt).getTime()) / 86400000;
  const late = RETURN_DAYS > 0 && ageDays > RETURN_DAYS;
  if (late && b.override !== true) return { error: `The return period (${RETURN_DAYS} days) has passed for this invoice`, status: 409 };
  await recalc(db, inv.id);                                      // makes sure gross_total is filled (invoices made before returns existed)
  const head = (await db.query("SELECT gross_total::float AS gross, returned_amount::float AS returned FROM invoice WHERE id = $1", [inv.id])).rows[0];
  const rows = (await db.query(
    `SELECT l.id, l.kind, l.part_id AS "partId", l.description, l.qty::float AS qty, l.amount::float AS amount, l.disc_amount::float AS disc, l.stock_loc AS loc,
            COALESCE((SELECT SUM(rl.qty) FROM sales_return_line rl WHERE rl.invoice_line_id = l.id), 0)::float AS ret
       FROM invoice_line l WHERE l.invoice_id = $1 ORDER BY l.id`, [inv.id])).rows;
  const netAll = r2(rows.reduce((x, l) => x + (l.amount - l.disc), 0));
  const factor = netAll > 0 ? head.gross / netAll : 0;           // item amount (after its discount) -> what the customer really paid for it (invoice discount + VAT)
  const byId = new Map(rows.map((l) => [l.id, l]));
  const take = new Map();
  const plan = [];
  let value = 0;
  for (const w of want) {
    const l = byId.get(toInt(w.lineId));
    if (!l) return { error: "Item not found on this invoice" };
    if (take.has(l.id)) return { error: "An item is listed twice" };
    if (!(l.amount > 0) || l.kind === "WARRANTY") return { error: `${l.description}: this item has no price and cannot be returned` };
    const q = r2(Number(w.qty));
    if (!(q > 0) || q > r2(l.qty - l.ret) + 0.001) return { error: `${l.description}: only ${r2(l.qty - l.ret)} can still be returned` };
    take.set(l.id, q);
    const amount = r2((l.amount - l.disc) * (q / l.qty) * factor);
    value = r2(value + amount);
    plan.push({ l, q, amount, restock: Boolean(l.partId) && w.restock !== false });
  }
  // every priced item is back: the invoice goes to exactly 0 (no cents left over from the rounding)
  if (rows.filter((l) => l.amount > 0 && l.kind !== "WARRANTY").every((l) => r2(l.ret + (take.get(l.id) || 0)) >= r2(l.qty) - 0.001)) value = r2(head.gross - head.returned);
  if (!(value > 0)) return { error: "Nothing to return" };
  const newTotal = r2(Math.max(0, head.gross - head.returned - value));
  const overpaid = r2(Math.max(0, inv.paid - newTotal));         // the money already paid that now belongs to the customer
  const cfg = await invoiceSettings(db);
  const returnNo = (await db.query("SELECT 'RET-' || lpad(nextval('sales_return_no_seq')::text, 5, '0') AS n")).rows[0].n;
  let transfer = 0, refund = overpaid, exchange = null;
  if (kind === "EXCHANGE") {
    const input = Array.isArray(b.newLines) ? b.newLines : [];
    if (!input.length) return { error: "Add the new items for the exchange" };
    if (input.length > 100) return { error: "Too many items" };
    exchange = await createSaleInvoice(db, req, { customerId: inv.cid, customerName: inv.cname, phone: inv.cphone, regNo: inv.creg, notes: `Exchange for ${inv.no} (${returnNo})` }, input);
    const nt = (await db.query("SELECT total::float AS t FROM invoice WHERE id = $1", [exchange.id])).rows[0].t;
    transfer = r2(Math.min(overpaid, nt));
    refund = r2(overpaid - transfer);
  }
  let method = null;
  if (refund > 0) {
    method = cfg.methods.find((m) => m === b.refundMethod && m !== "CREDIT") || null;
    if (!method) return { error: "Select how the money is given back" };
  }
  const ins = await db.query(
    `INSERT INTO sales_return (return_no, invoice_id, kind, reason, note, total_value, refund_amount, refund_method, transfer_amount, exchange_invoice_id, late_override, created_by)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12) RETURNING id`,
    [returnNo, inv.id, kind, reason, clean(b.note)?.slice(0, 500) || null, value, refund, method, transfer, exchange ? exchange.id : null, late, currentUserId(req)]);
  for (const x of plan) {
    await db.query("INSERT INTO sales_return_line (return_id, invoice_line_id, part_id, description, qty, amount, restock) VALUES ($1, $2, $3, $4, $5, $6, $7)", [ins.rows[0].id, x.l.id, x.l.partId, x.l.description, x.q, x.amount, x.restock]);
    if (x.restock) await stockReturned(db, { partId: x.l.partId, qty: x.q, locationId: x.l.loc, refNo: returnNo, userId: currentUserId(req) });
  }
  // the money that was paid for the exchange items is moved to the new invoice (not cash: it never leaves the drawer)
  if (exchange && transfer > 0) {
    await db.query("INSERT INTO invoice_payment (invoice_id, amount, method, reference, note, paid_at, received_by) VALUES ($1, $2, 'EXCHANGE', $3, $4, CURRENT_DATE, $5)", [exchange.id, transfer, returnNo, `Paid for ${inv.no}`, currentUserId(req)]);
    await recalc(db, exchange.id);
  }
  await audit(db, inv.id, req, kind, `${returnNo} ${kind === "EXCHANGE" ? "exchange" : "return"}: items worth Rs. ${fmtMoney(value)} (${reason})${refund > 0 ? `, Rs. ${fmtMoney(refund)} given back (${method})` : ""}${exchange ? `, new invoice ${exchange.no}` : ""}`, { returnNo, value, refund, transfer, reason, late });
  // withInvoice() runs the recalculation of this invoice after the new numbers are saved
  await db.query("UPDATE invoice SET returned_amount = returned_amount + $2, refunded_amount = refunded_amount + $3 WHERE id = $1", [inv.id, value, r2(refund + transfer)]);
  const ctx = { origin: req.headers.origin, proto: req.headers["x-forwarded-proto"] || req.protocol, host: req.get("host"), baseUrl: req.baseUrl };
  if (!b.noSms) res.once("finish", () => { if (res.statusCode === 200) sendReturnSms(inv.id, { returnNo, value, refund, exchangeInvoiceId: exchange?.id, exchangeInvoiceNo: exchange?.no }, ctx); });
  return { extra: { returnNo, exchangeInvoice: exchange ? { id: exchange.id, ref: `s${exchange.id}`, invoiceNo: exchange.no } : null, refund, transfer } };
}));

// POST /jobs/:id/payments  { amount, method, reference?, note?, paidAt?, tendered? }   (tendered = the cash the customer gave, CASH only)
// spare parts of the job's list on this invoice that Inventory has not (fully) issued to the job yet
async function notIssuedParts(db, invoiceId) {
  const r = await db.query(
    `SELECT l.description, s.qty::float AS qty, (s.issued_qty - s.returned_qty)::float AS issued
       FROM invoice_line l JOIN job_spare_part s ON s.part_id IS NOT NULL AND (
             s.id = CASE WHEN l.spare_key ~ '^P[0-9]+$' THEN substr(l.spare_key, 2)::int END
          OR (l.spare_key ~ '^E[0-9]+:' AND s.extra_scope_id = CASE WHEN l.spare_key ~ '^E[0-9]+:' THEN split_part(substr(l.spare_key, 2), ':', 1)::int END AND s.extra_item_id = split_part(l.spare_key, ':', 2)))
      WHERE l.invoice_id = $1 AND l.kind = 'PART' AND l.part_id IS NULL AND l.spare_key IS NOT NULL AND s.issued_qty - s.returned_qty < s.qty - 0.001 ORDER BY l.sort_order, l.id`, [invoiceId]).catch(() => ({ rows: [] }));
  return r.rows;
}

router.post("/jobs/:id/payments", authenticateToken, (req, res) => withInvoice(req, res, async (db, inv, root) => {
  if (inv.status === "CANCELLED") return { error: "The invoice is cancelled" };
  if (root) {                                               // a job invoice takes money only after the job is completed (counter sales have no job)
    const j = (await db.query(`SELECT j.status, (j.status = 'COMPLETED' OR (COALESCE((to_jsonb(d)->>'requires_initial_approval')::boolean, false) AND COALESCE((to_jsonb(d)->>'has_dept_transfer')::boolean, false) AND (to_jsonb(d)->>'dept_transfer_stage_no') IS NOT NULL AND (j.current_stage_no > (to_jsonb(d)->>'dept_transfer_stage_no')::int OR EXISTS (SELECT 1 FROM job_stage ts WHERE ts.job_id = j.id AND ts.stage_no = (to_jsonb(d)->>'dept_transfer_stage_no')::int AND ts.status = 'COMPLETED'))) OR (COALESCE((to_jsonb(d)->>'has_job_end')::boolean, false) AND (to_jsonb(d)->>'job_end_stage_no') IS NOT NULL
              AND (j.current_stage_no > (to_jsonb(d)->>'job_end_stage_no')::int
                   OR EXISTS (SELECT 1 FROM job_stage js WHERE js.job_id = j.id AND js.stage_no = (to_jsonb(d)->>'job_end_stage_no')::int AND js.status = 'COMPLETED')))) AS done
         FROM job j LEFT JOIN department d ON d.id = j.department_id WHERE j.id = $1`, [root])).rows[0];
    if (j && !j.done && j.status !== "CANCELLED") return { error: "Payments can be recorded after the job is completed" };
    const open = j && j.status !== "CANCELLED" ? await notIssuedParts(db, inv.id) : [];   // the parts must be issued from Inventory before the customer pays
    if (open.length) return { error: `Payment cannot be recorded yet. These spare parts are not issued from inventory: ${open.slice(0, 5).map((x) => x.description).join(", ")}${open.length > 5 ? ` and ${open.length - 5} more` : ""}. Ask Inventory & Spare Parts to issue them to the job first.` };
  }
  const b = req.body || {};
  const amount = money(b.amount);
  if (Number.isNaN(amount) || !(amount > 0)) return { error: "Enter the payment amount" };
  if (!(await invoiceSettings(db)).methods.includes(b.method)) return { error: "Select the payment method" };
  if (amount > r2(inv.total - inv.paid) + 0.001) return { error: "The payment is more than the balance" };
  if (b.method === "CREDIT") {   // on account: only for a job / customer, never more than what is still unpaid and not yet on credit
    if (!root) return { error: "Credit is only for a job invoice" };
    const onCredit = r2((await db.query("SELECT COALESCE(SUM(amount), 0)::float AS s FROM invoice_payment WHERE invoice_id = $1 AND voided_at IS NULL AND method = 'CREDIT'", [inv.id])).rows[0].s);
    if (amount > r2(inv.total - inv.paid - onCredit) + 0.001) return { error: "That is more than the amount that is not on credit yet" };
  }
  const paidAt = clean(b.paidAt);
  if (paidAt && !/^\d{4}-\d{2}-\d{2}$/.test(paidAt)) return { error: "Invalid payment date" };
  // cash: the money the customer handed over (the change to give back = tendered - amount)
  let tendered = null;
  if (b.method === "CASH" && b.tendered !== undefined && b.tendered !== null && String(b.tendered).trim() !== "") {
    tendered = money(b.tendered);
    if (Number.isNaN(tendered)) return { error: "Enter the cash received from the customer" };
    if (tendered + 0.001 < amount) return { error: "The cash received is less than the payment amount" };
  }
  let dueDate = null;
  if (b.method === "CREDIT") {   // credit needs the date the customer promises to pay by
    dueDate = clean(b.dueDate);
    if (!dueDate || !/^\d{4}-\d{2}-\d{2}$/.test(dueDate)) return { error: "Select the date the customer will pay by" };
    if (dueDate < (paidAt || new Date().toISOString().slice(0, 10))) return { error: "The due date cannot be before the credit date" };
  }
  // cheque: the number, the bank and the date written on it (a later date = a post-dated cheque); it goes to the Cheque Register as PENDING
  let chq = null;
  if (b.method === "CHEQUE") {
    const no = clean(b.reference)?.slice(0, 40), bk = clean(b.chequeBank)?.slice(0, 80), cd = clean(b.chequeDate), dr = clean(b.drawerName)?.slice(0, 120);
    if (!no) return { error: "Enter the cheque number" };
    if (!bk) return { error: "Enter the bank of the cheque" };
    if (!cd || !/^\d{4}-\d{2}-\d{2}$/.test(cd)) return { error: "Enter the date on the cheque" };
    const dup = await db.query("SELECT invoice_id FROM public.cheque WHERE lower(cheque_no) = lower($1) AND lower(bank_name) = lower($2) AND status IN ('PENDING','DEPOSITED','CLEARED') LIMIT 1", [no, bk]);
    if (dup.rowCount) return { error: "A cheque with this number and bank is already in the Cheque Register" };
    chq = { no, bk, cd, dr };
  }
  const payRow = await db.query("INSERT INTO invoice_payment (invoice_id, amount, method, reference, note, paid_at, received_by, tendered, due_date) VALUES ($1, $2, $3, $4, $5, COALESCE($6::date, CURRENT_DATE), $7, $8, $9::date) RETURNING id",
    [inv.id, amount, b.method, clean(b.reference)?.slice(0, 120) || null, clean(b.note)?.slice(0, 500) || null, paidAt, currentUserId(req), tendered, dueDate]);
  if (chq) {
    const cr = await db.query("INSERT INTO public.cheque (payment_id, invoice_id, cheque_no, bank_name, cheque_date, amount, drawer_name, received_at, created_by) VALUES ($1, $2, $3, $4, $5::date, $6, $7, COALESCE($8::date, CURRENT_DATE), $9) RETURNING id",
      [payRow.rows[0].id, inv.id, chq.no, chq.bk, chq.cd, amount, chq.dr, paidAt, currentUserId(req)]);
    await db.query("INSERT INTO public.cheque_event (cheque_id, user_id, status, note) VALUES ($1, $2, 'PENDING', 'Received with the invoice payment')", [cr.rows[0].id, currentUserId(req)]);
  }
  // Finance: the money received is booked on a bank / cash account (bank_account.routes.js; the chosen account, else the default one; a cheque only when it is cleared). A problem there never stops the payment.
  try { await loadSibling(["bank_account.routes", "bank_account"]).creditPayment(db, payRow.rows[0].id, b.bankAccountId); } catch (e) { if (e.code !== "MODULE_NOT_FOUND") console.error("bank credit:", e.message); }
  await audit(db, inv.id, req, b.method === "CREDIT" ? "CREDIT" : "PAYMENT", b.method === "CREDIT" ? `On credit: Rs. ${fmtMoney(amount)}, due ${dueDate}` : `Payment: Rs. ${fmtMoney(amount)} by ${b.method}${b.reference ? ` (${clean(b.reference)})` : ""}`, { amount, method: b.method, reference: clean(b.reference) || null, dueDate });
  // the payment is saved: once the request has been answered successfully, the customer gets the SMS with the invoice link
  const ctx = { origin: req.headers.origin, proto: req.headers["x-forwarded-proto"] || req.protocol, host: req.get("host"), baseUrl: req.baseUrl };
  if (!b.noSms && b.method !== "CREDIT") res.once("finish", () => { if (res.statusCode === 200) sendInvoiceSms(inv.id, amount, ctx); });
  if (b.method !== "CREDIT") res.once("finish", () => { if (res.statusCode === 200) notifyPaidToConsultant(inv.id); });   // the consultant is told when the invoice is paid in full
  return null;
}));
 
// PUT /jobs/:id/lines/:lid/discount  { mode: "PERCENT" | "AMOUNT", value }   -> the discount of one item (value 0 removes it)
router.put("/jobs/:id/lines/:lid/discount", authenticateToken, (req, res) => withInvoice(req, res, async (db, inv) => {
  if (inv.status === "CANCELLED") return { error: "The invoice is cancelled" };
  if (inv.status === "PAID") return { error: "The invoice is paid in full and locked. Void the payment first to change it." };
  if (inv.returned > 0) return { error: "This invoice has returned items and can no longer be edited" };
  const lid = toInt(req.params.lid);
  if (!Number.isInteger(lid)) return { error: "Invalid item" };
  const mode = req.body?.mode === "PERCENT" ? "PERCENT" : "AMOUNT";
  const v = money(req.body?.value ?? 0, mode === "PERCENT" ? 100 : 999999999);
  if (Number.isNaN(v)) return { error: mode === "PERCENT" ? "Enter a discount between 0 and 100 %" : "Invalid discount" };
  { const d = await denied(req, "discount", "give or change a discount"); if (d) return d; }
  const line = (await db.query("SELECT amount::float AS a, description, disc_mode AS dm, disc_value::float AS dv FROM invoice_line WHERE id = $1 AND invoice_id = $2", [lid, inv.id])).rows[0];
  if (!line) return { error: "Item not found", status: 404 };
  const d = mode === "PERCENT" ? r2(line.a * v / 100) : v;
  if (d > line.a + 0.001) return { error: "The discount is more than the item amount" };
  const maxPct = Number((await invoiceSettings(db)).maxDiscountPercent);
  const overLine = Number.isFinite(maxPct) && maxPct < 100 && d > r2(line.a * maxPct / 100) + 0.001;
  if (overLine && !(await permsOf(req)).discountOver) return { error: `The discount cannot be more than ${maxPct}% of the item amount. A manager can give a bigger discount.`, status: 403 };
  await db.query("UPDATE invoice_line SET disc_mode = $3, disc_value = $4 WHERE id = $1 AND invoice_id = $2", [lid, inv.id, mode, v]);
  if (fmtDisc(line.dm, line.dv) !== fmtDisc(mode, v)) await audit(db, inv.id, req, "ITEM_DISCOUNT", `Item discount (${line.description}): ${fmtDisc(line.dm, line.dv)} -> ${fmtDisc(mode, v)}${overLine ? ` (more than the ${maxPct}% limit, allowed by permission)` : ""}`, { from: { mode: line.dm, value: line.dv }, to: { mode, value: v } });
  return null;
}));
 

let sendPushToUser = null;
{
  const fsx = require("node:fs"), pathx = require("node:path");
  let found = ["push.routes", "push", "pushRoutes", "push.route", "push_routes", "notification.routes", "notifications"].map((n) => `./${n}`);
  try { found = found.concat(fsx.readdirSync(__dirname).filter((x) => /^push.*\.js$/i.test(x) && x !== pathx.basename(__filename)).map((x) => `./${x}`)); } catch (_) { /* ignore */ }
  for (const pth of found) {
    try { const m = require(pth); if (typeof m?.sendPushToUser === "function") { sendPushToUser = m.sendPushToUser; break; } }
    catch (e) { if (e.code !== "MODULE_NOT_FOUND" || !String(e.message).includes(pth.replace("./", ""))) console.error(`push file ${pth}:`, e.message); }
  }
}


// The invoice of a job is PAID in full -> the consultant of the job gets a notification: "payment complete, hand the vehicle over" (once per invoice; a problem here never affects the payment)
async function notifyPaidToConsultant(invoiceId) {
  try {
    if (!sendPushToUser) { console.error("paid notification: the push file (exports sendPushToUser) was not found in this folder"); return; }
    const i = (await pool.query(
      `SELECT i.invoice_no AS no, i.status, j.id AS "jobId", j.job_no AS "jobNo", j.reg_no AS reg, j.consultant_id AS "consultantId", c.customer_name AS customer
         FROM invoice i JOIN job j ON j.id = i.job_id LEFT JOIN customer c ON c.id = j.customer_id WHERE i.id = $1`, [invoiceId])).rows[0];
    if (!i || i.status !== "PAID" || !i.consultantId) return;
    // transferred jobs (Wash -> Mechanical ...) that are still being worked on: the vehicle cannot be handed over yet (checked again when such a job ends)
    const busy = await pool.query(`${LINKED_CTE} SELECT 1 FROM job lj JOIN c ON c.id = lj.id WHERE lj.id <> $1 AND lj.status = 'IN_PROGRESS' AND NOT EXISTS (SELECT 1 FROM job_end e WHERE e.job_id = lj.id AND e.copied_at IS NOT NULL) LIMIT 1`, [i.jobId]).catch(() => ({ rowCount: 0 }));
    if (busy.rowCount) return;
    const first = await pool.query("INSERT INTO invoice_paid_notice (invoice_id) VALUES ($1) ON CONFLICT DO NOTHING RETURNING invoice_id", [invoiceId]);
    if (!first.rowCount) return;
    await sendPushToUser(i.consultantId, { title: "Payment complete · hand over the vehicle", body: `${i.reg} · ${i.jobNo}${i.customer ? ` (${i.customer})` : ""}: ${i.no} is paid in full. You can hand the vehicle over.`, tag: `paid-${invoiceId}` });
  } catch (e) { console.error("paid notification:", e.message); }
}

// ---------- the invoice the customer gets by SMS when a payment is recorded (a page of the website, like the evidence report) ----------
const esc = (x) => String(x ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
const lkr = (n) => `Rs. ${Number(n || 0).toLocaleString("en-LK", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;

// the invoice as one phone-friendly HTML document (built from the database, no script)
async function invoiceDocHtml(db, invoiceId) {
  const row = (await db.query(
    `SELECT i.job_id AS "jobId", COALESCE(c.customer_name, i.sale_customer_name) AS customer, COALESCE(j.reg_no, i.sale_reg_no) AS reg, j.job_no AS "jobNo", c.contact_number AS phone, COALESCE(j.mileage_km, (SELECT v.mileage_km FROM customer_vehicle v WHERE v.id = j.vehicle_id)) AS mileage FROM invoice i
       LEFT JOIN job j ON j.id = i.job_id LEFT JOIN customer c ON c.id = j.customer_id WHERE i.id = $1`, [invoiceId])).rows[0];
  if (!row) return null;
  let v = await view(db, row.jobId, row.jobId ? null : invoiceId);
  if (!v) return null;
  if (v.invoice.taxEnabled && v.invoice.taxInclusive) {   // VAT included in the prices: the tax invoice shows every value without the VAT (price / (1 + VAT %)), the total is the same
    const f = 1 + (Number(v.invoice.taxPercent) || 0) / 100, x = (n) => r2((Number(n) || 0) / f);
    v = { ...v, lines: v.lines.map((l) => ({ ...l, netEx: x(l.net) })),   // unit price, discount and discounted unit price stay as priced (VAT included); only "Amount Excluding VAT" is without the VAT
      invoice: { ...v.invoice, subtotal: x(v.invoice.subtotal), lineDiscount: x(v.invoice.lineDiscount), discountAmount: x(v.invoice.discountAmount) } };
  }
  return require("./invoice_doc")(v, row, esc, lkr);   // the invoice on the company letterhead (invoice_doc.js + invoice_letterhead.jpg, same folder)
  // eslint-disable-next-line no-unreachable
  const I = v.invoice, co = I.company || {}, doc = I.doc || {};
  const pays = v.payments.filter((p) => !p.voidedAt);
  const lines = v.lines.map((l, n) => `<tr><td class="n">${n + 1}</td><td>${esc(l.description)}${l.returnedQty > 0 ? `<div class="small">Returned ${l.returnedQty} of ${l.qty}</div>` : ""}</td><td class="r">${l.qty}</td><td class="r">${lkr(l.unitPrice)}</td><td class="r">${l.discAmount > 0 ? `- ${lkr(l.discAmount)}` : ""}</td><td class="r b">${lkr(l.net)}</td></tr>`).join("");
  const sums = [["Subtotal", lkr(I.subtotal)], I.lineDiscount > 0 ? ["Item discounts", `- ${lkr(I.lineDiscount)}`] : null, I.discountAmount > 0 ? ["Discount", `- ${lkr(I.discountAmount)}`] : null, I.taxEnabled ? [`VAT ${I.taxPercent}%`, lkr(I.taxAmount)] : null, I.returnedAmount > 0 ? ["Returned items", `- ${lkr(I.returnedAmount)}`] : null]
    .filter(Boolean).map(([a, b]) => `<div class="s"><span>${a}</span><span>${b}</span></div>`).join("");
  const stamp = I.returnedAmount > 0 && I.total <= 0.005 ? "RETURNED" : I.status === "PAID" ? "PAID" : I.status === "PARTIAL" ? "PARTLY PAID" : I.status === "CANCELLED" ? "CANCELLED" : "UNPAID";
  return `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${esc(I.invoiceNo)}</title><style>
*{box-sizing:border-box}body{margin:0;background:#fff;color:#111;font:14px/1.45 system-ui,'Segoe UI',sans-serif}.wrap{max-width:820px;margin:0 auto;padding:22px 18px}
.top{display:flex;flex-wrap:wrap;justify-content:space-between;gap:12px;border-bottom:3px solid #8f0b0b;padding-bottom:12px}.co b{font-size:18px;color:#8f0b0b;letter-spacing:.03em}.co div{color:#555;font-size:12.5px}
.doc{text-align:right}.doc h1{margin:0;font-size:22px;letter-spacing:.06em}.stamp{display:inline-block;margin-top:4px;padding:2px 12px;border:2px solid #15803d;color:#15803d;font-weight:800;border-radius:6px;letter-spacing:.08em}.stamp.RETURNED{border-color:#6b7280;color:#6b7280}.stamp.UNPAID,.stamp.CANCELLED{border-color:#b91c1c;color:#b91c1c}.stamp.PARTLY{border-color:#d97706;color:#b45309}
.meta{display:grid;grid-template-columns:repeat(auto-fit,minmax(150px,1fr));gap:10px;margin:14px 0}.meta span{display:block;font-size:11px;text-transform:uppercase;letter-spacing:.06em;color:#777}
table{width:100%;border-collapse:collapse;margin-top:6px}th{background:#111;color:#fff;text-align:left;font-size:11.5px;text-transform:uppercase;letter-spacing:.05em;padding:7px 8px}td{padding:7px 8px;border-bottom:1px solid #e5e5e5;vertical-align:top}.r{text-align:right;white-space:nowrap}.b{font-weight:700}.n{color:#888;width:28px}
.tot{margin:14px 0 0 auto;max-width:330px}.s{display:flex;justify-content:space-between;padding:3px 0}.grand{display:flex;justify-content:space-between;border-top:2px solid #111;margin-top:6px;padding-top:6px;font-size:17px;font-weight:800}.due{color:#b91c1c}
h3{margin:20px 0 6px;font-size:12px;text-transform:uppercase;letter-spacing:.08em;color:#8f0b0b}.small{font-size:12px;color:#555}.note{margin-top:16px;border-top:1px solid #ddd;padding-top:10px}
@media(max-width:560px){.doc{text-align:left}th:nth-child(4),td:nth-child(4){display:none}}
</style></head><body><div class="wrap">
<div class="top"><div class="co"><b>${esc(co.name || "")}</b><div>${esc(co.address || "")}</div><div>${esc([co.phone, co.email].filter(Boolean).join(" · "))}</div>${I.vatRegNo ? `<div>VAT Reg. No: ${esc(I.vatRegNo)}</div>` : ""}</div>
<div class="doc"><h1>INVOICE</h1><div><b>${esc(I.invoiceNo)}</b></div><div class="stamp ${stamp.split(" ")[0]}">${stamp}</div></div></div>
<div class="meta"><div><span>Bill to</span><b>${esc(row.customer || "")}</b></div><div><span>Vehicle</span><b>${esc(row.reg || "-")}</b></div><div><span>Date</span><b>${esc(String(I.createdAt instanceof Date ? I.createdAt.toISOString() : I.createdAt).slice(0, 10))}</b></div>${row.jobNo ? `<div><span>Job</span><b>${esc(row.jobNo)}</b></div>` : ""}</div>
<table><thead><tr><th>#</th><th>Item</th><th class="r">Qty</th><th class="r">Unit price</th><th class="r">Discount</th><th class="r">Amount</th></tr></thead><tbody>${lines}</tbody></table>
<div class="tot">${sums}<div class="grand"><span>Total</span><span>${lkr(I.total)}</span></div><div class="s"><span>Paid</span><span>${lkr(I.paidAmount)}</span></div><div class="s b ${I.balance > 0 ? "due" : ""}"><span>Balance</span><span>${lkr(I.balance)}</span></div></div>
${pays.length ? `<h3>Payments</h3>${pays.map((p) => `<div class="s"><span>${esc(p.paidAt)} · ${p.method === "EXCHANGE" ? "Exchange credit" : esc(String(p.method).charAt(0) + String(p.method).slice(1).toLowerCase())}${p.reference ? ` · ${esc(p.reference)}` : ""}</span><b>${lkr(p.amount)}</b></div>`).join("")}` : ""}
${(v.returns || []).length ? `<h3>Returns</h3>${v.returns.map((r) => `<div class="s"><span>${esc(r.returnNo)} · ${esc(String(r.createdAt instanceof Date ? r.createdAt.toISOString() : r.createdAt).slice(0, 10))} · ${r.kind === "EXCHANGE" ? "Exchange" : "Return"}${r.exchangeInvoiceNo ? ` (new invoice ${esc(r.exchangeInvoiceNo)})` : ""}</span><b>- ${lkr(r.totalValue)}</b></div>${r.lines.map((x) => `<div class="small">${x.qty} x ${esc(x.description)}</div>`).join("")}${r.refundAmount > 0 ? `<div class="small">Money given back: ${lkr(r.refundAmount)}</div>` : ""}`).join("")}` : ""}
${I.notes ? `<div class="note small">${esc(I.notes)}</div>` : ""}
${doc.bank && I.balance > 0 ? `<h3>Bank details</h3><div class="small">${esc(doc.bank.name || "")} · ${esc(doc.bank.accountName || "")} · ${esc(doc.bank.accountNo || "")}${doc.bank.branch ? ` · ${esc(doc.bank.branch)}` : ""}</div>` : ""}
${doc.footerNote ? `<div class="note small">${esc(doc.footerNote)}</div>` : ""}
</div></body></html>`;
}

async function ensureInvoiceToken(db, invoiceId) {
  const cur = (await db.query("SELECT public_token FROM invoice WHERE id = $1", [invoiceId])).rows[0];
  if (cur?.public_token) return cur.public_token;
  const token = require("crypto").randomBytes(24).toString("hex");
  const r = await db.query("UPDATE invoice SET public_token = $2 WHERE id = $1 AND public_token IS NULL RETURNING public_token", [invoiceId, token]);
  return r.rows[0]?.public_token || (await db.query("SELECT public_token FROM invoice WHERE id = $1", [invoiceId])).rows[0]?.public_token;
}

// SMS to the customer after a payment: the amount received + the link of the invoice (a problem here never affects the payment itself)
async function sendInvoiceSms(invoiceId, amount, ctx) {
  try {
    const { sendSms } = require("../services/sms.service");
    const i = (await pool.query(
      `SELECT i.invoice_no AS no, i.total::float AS total, i.paid_amount::float AS paid, COALESCE(j.reg_no, i.sale_reg_no) AS reg,
              COALESCE(NULLIF(c.alt_contact_number, ''), c.contact_number, i.sale_phone) AS phone, COALESCE(c.contact_number, i.sale_phone) AS "mainPhone"
         FROM invoice i LEFT JOIN job j ON j.id = i.job_id LEFT JOIN customer c ON c.id = j.customer_id WHERE i.id = $1`, [invoiceId])).rows[0];
    if (!i) return;
    const token = await ensureInvoiceToken(pool, invoiceId);
    const app = String(process.env.PUBLIC_APP_URL || ctx.origin || "").replace(/\/+$/, "");
    const api = String(process.env.PUBLIC_API_URL || `${ctx.proto}://${ctx.host}`).replace(/\/+$/, "");
    const mount = ctx.baseUrl || "/invoice";
    const link = app ? `${app}/invoice/${token}?p=${encodeURIComponent(mount)}` : `${api}${mount}/public/invoice/${token}`;
    const balance = r2(i.total - i.paid);
    const text = `Thank you! We received ${lkr(amount)}${i.reg ? ` for ${i.reg}` : ""} (${i.no}).${balance > 0 ? ` Balance ${lkr(balance)}.` : " Paid in full."} View your invoice: ${link}`;
    let sms = await sendSms(i.phone, text, { kind: "invoice" });
    if (!sms?.sent && i.mainPhone && i.mainPhone !== i.phone) sms = await sendSms(i.mainPhone, text, { kind: "invoice" });
    if (!sms?.sent) console.error("invoice sms:", sms?.error);
  } catch (e) { console.error("invoice sms:", e.message); }
}

// SMS to the customer after a return / exchange (a problem here never affects the return itself)
async function sendReturnSms(invoiceId, info, ctx) {
  try {
    const { sendSms } = require("../services/sms.service");
    const i = (await pool.query(
      `SELECT i.invoice_no AS no, i.total::float AS total, i.paid_amount::float AS paid, COALESCE(j.reg_no, i.sale_reg_no) AS reg,
              COALESCE(NULLIF(c.alt_contact_number, ''), c.contact_number, i.sale_phone) AS phone, COALESCE(c.contact_number, i.sale_phone) AS "mainPhone"
         FROM invoice i LEFT JOIN job j ON j.id = i.job_id LEFT JOIN customer c ON c.id = j.customer_id WHERE i.id = $1`, [invoiceId])).rows[0];
    if (!i || !(i.phone || i.mainPhone)) return;
    const linkId = info.exchangeInvoiceId || invoiceId;             // an exchange: the link opens the new invoice
    const token = await ensureInvoiceToken(pool, linkId);
    const app = String(process.env.PUBLIC_APP_URL || ctx.origin || "").replace(/\/+$/, "");
    const api = String(process.env.PUBLIC_API_URL || `${ctx.proto}://${ctx.host}`).replace(/\/+$/, "");
    const mount = ctx.baseUrl || "/invoice";
    const link = app ? `${app}/invoice/${token}?p=${encodeURIComponent(mount)}` : `${api}${mount}/public/invoice/${token}`;
    const text = info.exchangeInvoiceNo
      ? `${info.returnNo}: exchange done for ${i.no}${i.reg ? ` (${i.reg})` : ""}. New invoice ${info.exchangeInvoiceNo}.${info.refund > 0 ? ` Refunded ${lkr(info.refund)}.` : ""} View: ${link}`
      : `${info.returnNo}: return recorded for ${i.no}${i.reg ? ` (${i.reg})` : ""}, items worth ${lkr(info.value)}.${info.refund > 0 ? ` Refunded ${lkr(info.refund)}.` : ""}${r2(i.total - i.paid) > 0 ? ` Balance ${lkr(r2(i.total - i.paid))}.` : ""} View: ${link}`;
    let sms = await sendSms(i.phone || i.mainPhone, text, { kind: "invoice" });
    if (!sms?.sent && i.mainPhone && i.mainPhone !== i.phone) sms = await sendSms(i.mainPhone, text, { kind: "invoice" });
    if (!sms?.sent) console.error("return sms:", sms?.error);
  } catch (e) { console.error("return sms:", e.message); }
}

// GET /public/invoice/:token   (NO login - the long random token is the key)
router.get("/public/invoice/:token", async (req, res) => {
  const token = clean(req.params.token);
  if (!token || !/^[a-f0-9]{16,64}$/.test(token)) return res.status(404).send("Invoice not found");
  try {
    const r = await pool.query("SELECT id FROM invoice WHERE public_token = $1", [token]);
    const html = r.rows[0] ? await invoiceDocHtml(pool, r.rows[0].id) : null;
    if (!html) return res.status(404).send("Invoice not found");
    res.set("Content-Type", "text/html; charset=utf-8");
    res.set("X-Robots-Tag", "noindex");
    res.set("Content-Security-Policy", "default-src 'none'; img-src * data:; style-src 'unsafe-inline'; font-src * data:");
    return res.send(html);
  } catch (e) { console.error("public invoice:", e.code, e.message); return res.status(500).send("Server error"); }
});

// GET /public/invoice-data/:token   (NO login): the invoice document for the website page /invoice/<token>
router.get("/public/invoice-data/:token", async (req, res) => {
  const token = clean(req.params.token);
  if (!token || !/^[a-f0-9]{16,64}$/.test(token)) return res.status(404).json({ message: "Invoice not found" });
  try {
    const r = await pool.query("SELECT id, invoice_no AS no FROM invoice WHERE public_token = $1", [token]);
    const html = r.rows[0] ? await invoiceDocHtml(pool, r.rows[0].id) : null;
    if (!html) return res.status(404).json({ message: "Invoice not found" });
    res.set("X-Robots-Tag", "noindex");
    return res.json({ html, invoiceNo: r.rows[0].no });
  } catch (e) { console.error("public invoice data:", e.code, e.message); return res.status(500).json({ message: "Server error" }); }
});

// POST /jobs/:id/notify-ready -> the job is completed: everybody with the Sales Invoice privilege gets a notification (once per job)
router.post("/jobs/:id/notify-ready", authenticateToken, async (req, res) => {
  try {
    const jobId = toInt(req.params.id);
    if (!Number.isInteger(jobId)) return res.status(400).json({ message: "Invalid job" });
    const root = await rootJobId(pool, jobId).catch(() => null);
    if (!root) return res.status(404).json({ message: "Job not found" });
    // a job of the chain has ended: if the invoice is already paid in full, the consultant is told now (in the background)
    pool.query("SELECT id FROM invoice WHERE job_id = $1", [root]).then((r) => { if (r.rows[0]) return notifyPaidToConsultant(r.rows[0].id); }).catch(() => {});
    const job = await jobInfo(pool, root);
    // Wash, "No transfer": the transfer stage is done, so the invoice is ready even though the job itself is still open (the later stages do not push again: once per job)
    let early = false;
    if (req.body?.afterTransfer === true) {
      const self = await jobInfo(pool, jobId).catch(() => null);
      early = !!self && /wash/i.test(self.departmentName || "") && self.status !== "CANCELLED"
        && (await pool.query("SELECT 1 FROM job_dept_transfer_header WHERE job_id = $1 AND completed_at IS NOT NULL", [jobId])).rowCount > 0
        && (await pool.query("SELECT 1 FROM job_dept_transfer WHERE job_id = $1 AND transferred", [jobId])).rowCount === 0;
    }
    if (!job || job.status === "CANCELLED" || (!job.isCompleted && !early)) return res.json({ sent: false, reason: "not completed" });
    // the job is finished: its status becomes COMPLETED (the Jobs dashboard / tables show it)
    if (!early && job.status !== "COMPLETED") await pool.query("UPDATE job SET status = 'COMPLETED', updated_at = CURRENT_TIMESTAMP WHERE id = $1 AND status IS DISTINCT FROM 'CANCELLED'", [root]);
    const first = await pool.query("INSERT INTO job_invoice_notice (job_id) VALUES ($1) ON CONFLICT DO NOTHING RETURNING job_id", [root]);
    if (!first.rowCount) return res.json({ sent: false, reason: "already sent" });
    const invId = await createInvoice(pool, root, currentUserId(req)).catch(() => null);
    const inv = invId ? (await pool.query("SELECT invoice_no AS no, GREATEST(total - paid_amount, 0)::float AS balance FROM invoice WHERE id = $1", [invId])).rows[0] : null;
    if (!sendPushToUser) { console.error("sales invoice notification: the push file (exports sendPushToUser) was not found in this folder"); return res.json({ sent: false, reason: "no push service" }); }
    const envIds = String(process.env.SALES_INVOICE_MENU_IDS || "").split(",").map((x) => x.trim()).filter((x) => /^\d+$/.test(x) && Number(x) > 0).map(Number);
    const menu = envIds.length
      ? await pool.query("SELECT id, route FROM admin_uimenudata WHERE id = ANY($1::int[])", [envIds])
      : await pool.query(`SELECT id, route FROM admin_uimenudata WHERE status <> 'permission' AND (name ILIKE '%sales invoice%' OR route ILIKE '%sales-invoice%' OR route ILIKE '%sales_invoice%' OR route ILIKE '%salesinvoice%') ORDER BY (route IS NULL OR route IN ('#', '')), id`);
    if (menu.rowCount === 0) { console.error("sales invoice notification: no Sales Invoice menu row found (set SALES_INVOICE_MENU_IDS in .env)"); return res.json({ sent: false, reason: "no menu" }); }
    const ids = menu.rows.map((m) => m.id);
    const base = process.env.SALES_INVOICE_PUSH_URL || menu.rows.find((m) => m.route && m.route !== "#")?.route || "/";
    const url = `${base}${base.includes("?") ? "&" : "?"}job=${root}`;
    const users = await pool.query(
      `SELECT DISTINCT u.id FROM admin_user u JOIN admin_role r ON r.id = u.role_id
        WHERE r.privileges::text[] && $1::text[] AND COALESCE(r.status, 'active') = 'active'`, [ids.map(String)]);
    for (const u of users.rows) {
      await sendPushToUser(u.id, { title: early ? "Invoice ready" : "Job completed · invoice ready", body: `${job.jobNo} · ${job.regNo}: ${job.customerName}${inv ? ` · ${inv.no}` : ""}${inv && inv.balance > 0 ? ` · balance LKR ${inv.balance.toLocaleString("en-LK", { minimumFractionDigits: 2 })}` : ""}`, url });
    }
    return res.json({ sent: true, users: users.rowCount });
  } catch (e) { console.error("notify ready:", e.code, e.message); return res.status(500).json({ message: "Server error" }); }
});

// POST /jobs/:id/ensure -> creates the job invoice (called right after the job is activated; it is also created when the invoice is first opened)
router.post("/jobs/:id/ensure", authenticateToken, async (req, res) => {
  try {
    const jobId = toInt(req.params.id);
    if (!Number.isInteger(jobId)) return res.status(400).json({ message: "Invalid job" });
    const id = await createInvoice(pool, jobId, currentUserId(req));
    return res.json({ ok: true, created: Boolean(id) });
  } catch (e) { console.error("ensure invoice:", e.code, e.message); return res.status(500).json({ message: "Server error" }); }
});

// PUT /jobs/:id/consultant  { consultantId }   -> the vehicle's consultant is changed (any time before the job is completed / cancelled); the NEW consultant gets a push notification
router.put("/jobs/:id/consultant", authenticateToken, async (req, res) => {
  const jobId = toInt(req.params.id), newId = toInt(req.body?.consultantId);
  if (!Number.isInteger(jobId)) return res.status(400).json({ message: "Invalid job" });
  if (!Number.isInteger(newId)) return res.status(400).json({ message: "Select the consultant" });
  { const d = await denied(req, "changeConsultant", "change the consultant"); if (d) return res.status(d.status).json({ message: d.error }); }
  const client = await pool.connect();
  let info = null;
  try {
    await client.query("BEGIN");
    const job = (await client.query("SELECT j.id, j.job_no AS \"jobNo\", j.reg_no AS \"regNo\", j.status, j.consultant_id AS \"oldId\" FROM job j WHERE j.id = $1 FOR UPDATE", [jobId])).rows[0];
    if (!job) { await client.query("ROLLBACK"); return res.status(404).json({ message: "Job not found" }); }
    if (job.status !== "IN_PROGRESS") { await client.query("ROLLBACK"); return res.status(409).json({ message: job.status === "CANCELLED" ? "This job is cancelled" : "This job is completed. The consultant cannot be changed." }); }
    if (Number(job.oldId) === newId) { await client.query("ROLLBACK"); return res.status(400).json({ message: "This consultant is already assigned to the job" }); }
    const con = (await client.query("SELECT id, trim(concat(first_name, ' ', last_name)) AS name FROM admin_user WHERE id = $1 AND role_id = 2 AND lower(status) = 'active'", [newId])).rows[0];
    if (!con) { await client.query("ROLLBACK"); return res.status(400).json({ message: "Invalid consultant" }); }
    await client.query("UPDATE job SET consultant_id = $2, updated_at = CURRENT_TIMESTAMP WHERE id = $1", [jobId, newId]);
    await client.query("INSERT INTO job_consultant_change (job_id, from_consultant, to_consultant, changed_by) VALUES ($1, $2, $3, $4)", [jobId, job.oldId || null, newId, currentUserId(req)]);
    await client.query("COMMIT");
    info = { job, con };
  } catch (e) {
    try { await client.query("ROLLBACK"); } catch (_) { /* ignore */ }
    console.error("change consultant:", e.code, e.message);
    return res.status(500).json({ message: "Server error" });
  } finally { client.release(); }
  // push to the NEW consultant (after the change is saved; a failed push never undoes the change)
  let pushed = false;
  try {
    if (!sendPushToUser) console.error("consultant push: the push file (exports sendPushToUser) was not found in this folder");
    else { await sendPushToUser(newId, { title: "Job assigned to you", body: `${info.job.jobNo}${info.job.regNo ? ` · ${info.job.regNo}` : ""}: the consultant of this job was changed to you`, tag: `job-assigned-${jobId}`, url: `${process.env.JOBS_PUSH_URL || process.env.PUSH_CLICK_URL || "/"}?jobNo=${encodeURIComponent(info.job.jobNo)}` }); pushed = true; }
  } catch (e) { console.error("consultant push:", e.message); }
  return res.json({ ok: true, consultantName: info.con.name, pushed });
});

// POST /jobs/:id/cancel  { reason, inspectionFee? }
// The job is cancelled and a record is kept (reason, fee, who, when). With an inspection fee the invoice holds ONLY that fee;
// without a fee the invoice is cancelled (nothing to pay).
router.post("/jobs/:id/cancel", authenticateToken, async (req, res) => {
  const jobId = toInt(req.params.id);
  if (!Number.isInteger(jobId)) return res.status(400).json({ message: "Invalid job" });
  { const d = await denied(req, "cancelJob", "cancel a job"); if (d) return res.status(d.status).json({ message: d.error }); }   // the "job.cancel" permission (everybody until that permission row exists)
  const reason = clean(req.body?.reason)?.slice(0, 500);
  if (!reason || reason.length < 3) return res.status(400).json({ message: "Type the reason for cancelling the job" });
  const feeRaw = req.body?.inspectionFee;
  const fee = feeRaw === undefined || feeRaw === null || feeRaw === "" ? 0 : money(feeRaw, 100000000);
  if (!Number.isFinite(fee)) return res.status(400).json({ message: "Enter a valid inspection fee" });
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const job = (await client.query("SELECT id, status, current_stage_no AS \"stageNo\" FROM job WHERE id = $1 FOR UPDATE", [jobId])).rows[0];
    if (!job) { await client.query("ROLLBACK"); return res.status(404).json({ message: "Job not found" }); }
    if (job.status === "CANCELLED") { await client.query("ROLLBACK"); return res.status(409).json({ message: "This job is already cancelled" }); }
    if (job.status === "COMPLETED") { await client.query("ROLLBACK"); return res.status(409).json({ message: "A completed job cannot be cancelled" }); }
    // spare parts that are issued to the technician must go back to the stock first (a reservation alone is released below)
    const out = (await client.query("SELECT name, brand, (issued_qty - returned_qty)::float AS net FROM job_spare_part WHERE job_id = $1 AND issued_qty - returned_qty > 0 ORDER BY id", [jobId])).rows;
    if (out.length) {
      await client.query("ROLLBACK");
      const list = out.slice(0, 5).map((x) => `${x.name}${x.brand ? ` (${x.brand})` : ""} x ${x.net}`).join(", ") + (out.length > 5 ? ` and ${out.length - 5} more` : "");
      return res.status(409).json({ code: "PARTS_ISSUED", message: `Return the issued spare parts to the stock before cancelling the job: ${list}` });
    }
    const root = await rootJobId(client, jobId);
    let inv = (await client.query("SELECT id, paid_amount::float AS paid FROM invoice WHERE job_id = $1 FOR UPDATE", [root])).rows[0];
    if (inv && inv.paid > 0) { await client.query("ROLLBACK"); return res.status(409).json({ message: "A payment is already recorded on the job invoice. Void the payment first." }); }

    await client.query("INSERT INTO job_cancellation (job_id, reason, inspection_fee, stage_no, cancelled_by) VALUES ($1, $2, $3, $4, $5)", [jobId, reason, fee, job.stageNo, currentUserId(req)]);
    await client.query("UPDATE job SET status = 'CANCELLED', updated_at = CURRENT_TIMESTAMP WHERE id = $1", [jobId]);
    // the stock that was only RESERVED for this job goes back to the available stock
    const held = (await client.query("SELECT id, part_id, reserve_location_id AS loc, reserved_qty::float AS qty FROM job_spare_part WHERE job_id = $1 AND reserved_qty > 0 FOR UPDATE", [jobId])).rows;
    for (const h of held) {
      if (h.loc) await client.query("UPDATE stock_balance SET qty_reserved = GREATEST(0, qty_reserved - $3) WHERE part_id = $1 AND location_id = $2", [h.part_id, h.loc, h.qty]);
      await client.query("UPDATE job_spare_part SET reserved_qty = 0, reserve_location_id = NULL, updated_at = CURRENT_TIMESTAMP WHERE id = $1", [h.id]);
    }

    // the invoice that was already created stays as it was (its lines are kept for the record) but is marked CANCELLED
    // inventory items that were added to the job invoice by hand go back to the stock
    if (inv) {
      const back = (await client.query("SELECT l.part_id, l.qty::float AS qty, l.stock_loc AS loc, i.invoice_no AS no FROM invoice_line l JOIN invoice i ON i.id = l.invoice_id WHERE l.invoice_id = $1 AND l.source = 'MANUAL' AND l.part_id IS NOT NULL", [inv.id])).rows;
      for (const b of back) await stockBack(client, { partId: b.part_id, qty: b.qty, locationId: b.loc, invoiceNo: b.no, userId: currentUserId(req), note: "Job cancelled, invoice item back to stock", jobId: root });
      await client.query("UPDATE invoice SET status = 'CANCELLED', updated_at = CURRENT_TIMESTAMP WHERE id = $1", [inv.id]);
    }
    // an inspection fee gets its OWN new invoice (linked to the cancelled job)
    if (fee > 0) {
      const cfg = await invoiceSettings(pool);
      const who = (await client.query("SELECT c.id AS cid, c.customer_name AS name, c.contact_number AS phone, j.reg_no AS reg, j.job_no AS no FROM job j JOIN customer c ON c.id = j.customer_id WHERE j.id = $1", [jobId])).rows[0];
      const no = await nextInvoiceNo(client, cfg, Boolean(cfg.vatDefaultOn));
      const fi = (await client.query(
        `INSERT INTO invoice (invoice_no, job_id, tax_enabled, tax_percent, notes, created_by, sale_customer_id, sale_customer_name, sale_phone, sale_reg_no, cancelled_job_id, tax_inclusive)
         VALUES ($1, NULL, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11) RETURNING id`,
        [no, cfg.vatDefaultOn, cfg.vatPercent, `Inspection fee - job ${who.no} was cancelled`, currentUserId(req), who.cid, who.name, who.phone || null, who.reg || null, jobId, Boolean(cfg.vatInclusive)])).rows[0];
      await client.query("INSERT INTO invoice_line (invoice_id, source, kind, description, qty, unit_price, amount, sort_order) VALUES ($1, 'MANUAL', 'OTHER', 'Inspection fee', 1, $2, $2, 1)", [fi.id, fee]);
      await recalc(client, fi.id);
      await client.query("UPDATE job_cancellation SET fee_invoice_id = $2 WHERE job_id = $1", [jobId, fi.id]);
    }
    await client.query("COMMIT");
    return res.json({ ok: true, job: await jobInfo(pool, jobId), inspectionFee: fee });
  } catch (e) {
    try { await client.query("ROLLBACK"); } catch (_) { /* ignore */ }
    if (e.code === "23505") return res.status(409).json({ message: "This job is already cancelled" });
    console.error("cancel job:", e.code, e.message);
    return res.status(500).json({ message: "Server error" });
  } finally { client.release(); }
});

// POST /jobs/:id/remove  { reason, confirmJobNo }
// DELETES the job and everything that belongs to it (invoice, inspections, evidence, bay work, ...). Only for users with the "job.remove" permission
// (OFF for everybody until the permission row exists and a role has it). Refused while a payment is recorded or spare parts are still issued.
router.post("/jobs/:id/remove", authenticateToken, async (req, res) => {
  const jobId = toInt(req.params.id);
  if (!Number.isInteger(jobId)) return res.status(400).json({ message: "Invalid job" });
  { const d = await denied(req, "removeJob", "remove a job"); if (d) return res.status(d.status).json({ message: d.error }); }
  const reason = clean(req.body?.reason)?.slice(0, 500);
  if (!reason || reason.length < 3) return res.status(400).json({ message: "Type the reason for removing the job" });
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const job = (await client.query(
      `SELECT j.id, j.job_no AS "jobNo", j.reg_no AS "regNo", j.status, j.current_stage_no AS "stageNo", c.customer_name AS customer
         FROM job j LEFT JOIN customer c ON c.id = j.customer_id WHERE j.id = $1 FOR UPDATE OF j`, [jobId])).rows[0];
    if (!job) { await client.query("ROLLBACK"); return res.status(404).json({ message: "Job not found" }); }
    if (String(req.body?.confirmJobNo || "").trim().toUpperCase() !== String(job.jobNo || "").toUpperCase()) { await client.query("ROLLBACK"); return res.status(400).json({ message: `Type the job number (${job.jobNo}) to confirm` }); }
    // jobs made from this job (a department transfer): they share its invoice, so they must be removed first
    const kids = (await client.query("SELECT job_no AS \"jobNo\" FROM job WHERE source_job_id = $1 ORDER BY id", [jobId])).rows;
    if (kids.length) { await client.query("ROLLBACK"); return res.status(409).json({ message: `Other jobs were created from this job (${kids.map((k) => k.jobNo).join(", ")}). Remove those first.` }); }
    // spare parts that are issued to the technician must go back to the stock first
    const out = (await client.query("SELECT name, brand, (issued_qty - returned_qty)::float AS net FROM job_spare_part WHERE job_id = $1 AND issued_qty - returned_qty > 0 ORDER BY id", [jobId])).rows;
    if (out.length) {
      await client.query("ROLLBACK");
      const list = out.slice(0, 5).map((x) => `${x.name}${x.brand ? ` (${x.brand})` : ""} x ${x.net}`).join(", ") + (out.length > 5 ? ` and ${out.length - 5} more` : "");
      return res.status(409).json({ code: "PARTS_ISSUED", message: `Return the issued spare parts to the stock before removing the job: ${list}` });
    }
    const root = await rootJobId(client, jobId);
    const inv = (await client.query("SELECT id, invoice_no AS no, paid_amount::float AS paid FROM invoice WHERE job_id = $1 FOR UPDATE", [root])).rows[0];
    if (inv && inv.paid > 0) { await client.query("ROLLBACK"); return res.status(409).json({ message: "A payment is recorded on the invoice of this job. Void the payment first." }); }
    const fee = (await client.query("SELECT cn.fee_invoice_id AS id, fi.paid_amount::float AS paid FROM job_cancellation cn LEFT JOIN invoice fi ON fi.id = cn.fee_invoice_id WHERE cn.job_id = $1", [jobId])).rows[0];
    if (fee && fee.id && fee.paid > 0) { await client.query("ROLLBACK"); return res.status(409).json({ message: "The cancellation fee invoice of this job has a payment. Void the payment first." }); }

    // reserved stock goes back to the available stock
    const held = (await client.query("SELECT id, part_id, reserve_location_id AS loc, reserved_qty::float AS qty FROM job_spare_part WHERE job_id = $1 AND reserved_qty > 0 FOR UPDATE", [jobId])).rows;
    for (const h of held) if (h.loc) await client.query("UPDATE stock_balance SET qty_reserved = GREATEST(0, qty_reserved - $3) WHERE part_id = $1 AND location_id = $2", [h.part_id, h.loc, h.qty]);
    // inventory items that were added to the invoice by hand go back to the stock
    if (inv) {
      const back = (await client.query("SELECT l.part_id, l.qty::float AS qty, l.stock_loc AS loc FROM invoice_line l WHERE l.invoice_id = $1 AND l.source = 'MANUAL' AND l.part_id IS NOT NULL", [inv.id])).rows;
      for (const b of back) await stockBack(client, { partId: b.part_id, qty: b.qty, locationId: b.loc, invoiceNo: inv.no, userId: currentUserId(req), note: `Job ${job.jobNo} removed, invoice item back to stock`, jobId: null });
    }
    await client.query("INSERT INTO job_remove_log (job_id, job_no, reg_no, customer_name, job_status, stage_no, invoice_no, reason, removed_by) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)",
      [jobId, job.jobNo, job.regNo, job.customer, job.status, job.stageNo, inv ? inv.no : null, reason, currentUserId(req)]);
    if (fee && fee.id) await client.query("DELETE FROM invoice WHERE id = $1", [fee.id]);
    await client.query("DELETE FROM job_cancellation WHERE job_id = $1", [jobId]);
    await client.query("DELETE FROM job_dept_transfer WHERE new_job_id = $1 OR job_id = $1", [jobId]);
    await client.query("DELETE FROM job WHERE id = $1", [jobId]);   // everything else (invoice, inspections, evidence, bay work ...) is deleted with it (ON DELETE CASCADE)
    await client.query("COMMIT");
    return res.json({ ok: true, jobNo: job.jobNo });
  } catch (e) {
    try { await client.query("ROLLBACK"); } catch (_) { /* ignore */ }
    console.error("remove job:", e.code, e.message);
    return res.status(500).json({ message: e.code === "23503" ? "This job is still used by other records and cannot be removed." : "Server error" });
  } finally { client.release(); }
});

// DELETE /jobs/:id/payments/:pid   (void a payment; it stays in the list as voided)
router.delete("/jobs/:id/payments/:pid", authenticateToken, (req, res) => withInvoice(req, res, async (db, inv) => {
  const pid = toInt(req.params.pid);
  if (!Number.isInteger(pid)) return { error: "Invalid payment" };
  { const d = await denied(req, "voidPayment", "void a payment"); if (d) return d; }
  const chq = (await db.query("SELECT id, status FROM public.cheque WHERE payment_id = $1", [pid])).rows[0];   // a cheque that is with the bank is handled in the Cheque Register (Return)
  if (chq && (chq.status === "DEPOSITED" || chq.status === "CLEARED")) return { error: "This cheque is already with the bank. Mark it as Returned in Finance > Cheque Register instead." };
  const r = await db.query("UPDATE invoice_payment SET voided_at = CURRENT_TIMESTAMP, voided_by = $3 WHERE id = $1 AND invoice_id = $2 AND voided_at IS NULL RETURNING amount::float AS amount, method", [pid, inv.id, currentUserId(req)]);
  if (!r.rowCount) return { error: "Payment not found" };
  if (chq && chq.status === "PENDING") {   // the cheque in hand is cancelled together with its payment
    await db.query("UPDATE public.cheque SET status = 'CANCELLED', updated_at = CURRENT_TIMESTAMP WHERE id = $1", [chq.id]);
    await db.query("INSERT INTO public.cheque_event (cheque_id, user_id, status, note) VALUES ($1, $2, 'CANCELLED', 'Payment voided on the invoice')", [chq.id, currentUserId(req)]);
  }
  try { await loadSibling(["bank_account.routes", "bank_account"]).voidPayment(db, pid); } catch (e) { if (e.code !== "MODULE_NOT_FOUND") console.error("bank void:", e.message); }   // Finance: the credit leaves the bank / cash account
  await audit(db, inv.id, req, "PAYMENT_VOID", `Payment voided: Rs. ${fmtMoney(r.rows[0].amount)} (${r.rows[0].method})`, r.rows[0]);
  return null;
}));
 
// GET /jobs/:id/audit  -> who changed what on the invoice (newest first, last 200)
router.get("/jobs/:id/audit", authenticateToken, async (req, res) => {
  const ref = parseRef(req.params.id);
  if (!ref) return res.status(400).json({ message: "Invalid job" });
  try {
    const root = ref.job ? await rootJobId(pool, ref.job).catch(() => null) : null;
    const inv = ref.sale ? { id: ref.sale } : root ? (await pool.query("SELECT id FROM invoice WHERE job_id = $1", [root])).rows[0] : null;
    if (!inv) return res.json([]);
    const r = await pool.query(
      `SELECT a.id, a.at, a.action, a.summary, trim(concat(u.first_name, ' ', u.last_name)) AS "byName" FROM invoice_audit a LEFT JOIN admin_user u ON u.id = a.user_id WHERE a.invoice_id = $1 ORDER BY a.at DESC, a.id DESC LIMIT 200`, [inv.id]);
    return res.json(r.rows);
  } catch (e) { console.error("invoice audit:", e.code, e.message); return res.status(500).json({ message: "Server error" }); }
});

// GET /damaged?from=&to=   -> items that came back DAMAGED (returned but not put back in stock): by item and one row per return line
router.get("/damaged", authenticateToken, async (req, res) => {
  const ok = (v) => (/^\d{4}-\d{2}-\d{2}$/.test(String(v || "")) ? String(v) : null);
  let from = ok(req.query.from) || new Date().toISOString().slice(0, 7) + "-01", to = ok(req.query.to) || new Date().toISOString().slice(0, 10);
  if (from > to) [from, to] = [to, from];
  if ((new Date(to) - new Date(from)) / 86400000 > 731) return res.status(400).json({ message: "Select a range of two years or less" });
  try {
    // the cost of the item is read when the spare_part table has a cost column (cost_price / cost / purchase_price)
    const COST = `COALESCE((to_jsonb(p)->>'cost_price')::numeric, (to_jsonb(p)->>'cost')::numeric, (to_jsonb(p)->>'purchase_price')::numeric)`;
    const rows = (await pool.query(
      `SELECT to_char(r.created_at, 'YYYY-MM-DD HH24:MI') AS at, r.return_no AS "returnNo", i.invoice_no AS "invoiceNo", 's' || i.id AS ref, r.reason, l.description, l.qty::float AS qty, l.amount::float AS value, l.part_id AS "partId",
              (${COST} * l.qty)::float AS cost
         FROM sales_return_line l JOIN sales_return r ON r.id = l.return_id JOIN invoice i ON i.id = r.invoice_id LEFT JOIN spare_part p ON p.id = l.part_id
        WHERE l.part_id IS NOT NULL AND NOT l.restock AND r.created_at::date BETWEEN $1::date AND $2::date ORDER BY r.id DESC, l.id DESC LIMIT 500`, [from, to])).rows;
    const by = new Map();
    for (const x of rows) { const k = x.partId; const o = by.get(k) || { partId: k, name: x.description, qty: 0, value: 0, cost: null, n: 0 }; o.qty = r2(o.qty + x.qty); o.value = r2(o.value + x.value); o.n += 1; if (x.cost != null) o.cost = r2((o.cost || 0) + x.cost); by.set(k, o); }
    const byPart = [...by.values()].sort((a, b) => b.value - a.value);
    const hasCost = rows.some((x) => x.cost != null);
    return res.json({ range: { from, to }, rows, byPart, hasCost, totals: { lines: rows.length, qty: r2(rows.reduce((a, x) => a + x.qty, 0)), value: r2(rows.reduce((a, x) => a + x.value, 0)), cost: hasCost ? r2(rows.reduce((a, x) => a + (x.cost || 0), 0)) : null }, truncated: rows.length >= 500 });
  } catch (e) { console.error("damaged report:", e.code, e.message); return res.status(500).json({ message: "Server error" }); }
});

// ---------- Day close (the cash count at the end of the day) ----------
// All the figures of a day: money received per method (by payment date), money given back per method (refunds of returns, by return date), the cash that should be in the drawer.
async function dayFigures(db, date) {
  const [pay, ref, sale, ret, close, prev, byAcc] = await Promise.all([
    db.query("SELECT method, COUNT(*)::int AS n, COALESCE(SUM(amount), 0)::float AS v FROM invoice_payment WHERE voided_at IS NULL AND paid_at = $1::date GROUP BY method", [date]),
    db.query("SELECT refund_method AS method, COUNT(*)::int AS n, COALESCE(SUM(refund_amount), 0)::float AS v FROM sales_return WHERE refund_amount > 0 AND created_at::date = $1::date GROUP BY refund_method", [date]),
    db.query("SELECT COUNT(*)::int AS n, COALESCE(SUM(CASE WHEN gross_total = 0 THEN total + returned_amount ELSE gross_total END), 0)::float AS v FROM invoice WHERE status <> 'CANCELLED' AND created_at::date = $1::date", [date]),
    db.query("SELECT COUNT(*)::int AS n, COALESCE(SUM(total_value), 0)::float AS v, COALESCE(SUM(transfer_amount), 0)::float AS t FROM sales_return WHERE created_at::date = $1::date", [date]),
    db.query(`SELECT d.id, to_char(d.close_date, 'YYYY-MM-DD') AS date, d.opening_cash::float AS opening, d.cash_received::float AS "cashReceived", d.cash_refunded::float AS "cashRefunded", d.expected_cash::float AS expected, d.counted_cash::float AS counted,
                     d.difference::float AS difference, COALESCE(d.note, '') AS note, d.closed_at AS "closedAt", trim(concat(u.first_name, ' ', u.last_name)) AS "closedBy",
                     d.cash_moved::float AS moved, COALESCE(d.moved_to, '') AS "movedTo", d.moved_account_id AS "movedAccountId", d.moved_split AS "movedSplit"
                FROM day_close d LEFT JOIN admin_user u ON u.id = d.closed_by WHERE d.close_date = $1::date AND d.is_active`, [date]),
    db.query("SELECT to_char(close_date, 'YYYY-MM-DD') AS date, counted_cash::float AS counted FROM day_close WHERE is_active AND close_date < $1::date ORDER BY close_date DESC LIMIT 1", [date]),
    // which bank / cash account each payment of the day was booked on (Finance > Bank Accounts). A payment with no account (a cheque not cleared yet, nothing booked) has account = null.
    db.query(`SELECT p.method, a.id AS "accountId", a.bank_name || CASE WHEN a.account_no IS NOT NULL THEN ' - ' || a.account_no ELSE '' END AS label, a.kind, COUNT(*)::int AS n, COALESCE(SUM(p.amount), 0)::float AS v
                FROM invoice_payment p LEFT JOIN bank_account_txn t ON t.payment_id = p.id AND t.kind = 'PAYMENT' AND t.voided_at IS NULL LEFT JOIN bank_account a ON a.id = t.account_id
               WHERE p.voided_at IS NULL AND p.paid_at = $1::date AND p.method NOT IN ('CREDIT', 'EXCHANGE')
               GROUP BY p.method, a.id, a.bank_name, a.account_no, a.kind ORDER BY p.method, v DESC`, [date]).catch(() => ({ rows: [] })),
  ]);
  const P = pay.rows, F = ref.rows;
  const methods = [...new Set([...P.map((x) => x.method), ...F.map((x) => x.method)])].filter((m) => m !== "CREDIT" && m !== "EXCHANGE")
    .map((m) => ({ method: m, n: P.find((x) => x.method === m)?.n || 0, received: r2(P.find((x) => x.method === m)?.v || 0), refunded: r2(F.filter((x) => x.method === m).reduce((a, x) => a + x.v, 0)) }))
    .sort((a, b) => b.received - a.received);
  const cashReceived = r2(P.find((x) => x.method === "CASH")?.v || 0), cashRefunded = r2(F.filter((x) => x.method === "CASH").reduce((a, x) => a + x.v, 0));
  const closed = close.rows[0] || null;
  const opening = closed ? closed.opening : (prev.rows[0]?.counted ?? 0);
  return {
    date, methods, byAccount: byAcc.rows.map((x) => ({ method: x.method, accountId: x.accountId, label: x.label, kind: x.kind, n: x.n, amount: r2(x.v) })), onCredit: r2(P.find((x) => x.method === "CREDIT")?.v || 0), exchange: r2(P.find((x) => x.method === "EXCHANGE")?.v || 0),
    sales: { invoices: sale.rows[0].n, value: r2(sale.rows[0].v) }, returns: { n: ret.rows[0].n, value: r2(ret.rows[0].v) },
    received: r2(methods.reduce((a, m) => a + m.received, 0)), refunded: r2(methods.reduce((a, m) => a + m.refunded, 0)),
    cash: { opening: r2(opening), received: cashReceived, refunded: cashRefunded, moved: closed ? r2(closed.moved) : 0, expected: r2(opening + cashReceived - cashRefunded - (closed ? closed.moved : 0)) },
    suggestedOpening: r2(prev.rows[0]?.counted ?? 0), previousClose: prev.rows[0]?.date || null, close: closed,
  };
}
const dateOk = (v) => (/^\d{4}-\d{2}-\d{2}$/.test(String(v || "")) ? String(v) : null);

// GET /day-close?date=YYYY-MM-DD
router.get("/day-close", authenticateToken, async (req, res) => {
  const date = dateOk(req.query.date) || new Date().toISOString().slice(0, 10);
  try {
    const f = await dayFigures(pool, date);
    // a closed day keeps the figures of the moment it was closed; if the live figures differ now (a payment / return was entered after), say so
    f.changedAfterClose = Boolean(f.close) && (Math.abs(f.cash.expected - f.close.expected) > 0.004);
    f.can = await permsOf(req);
    return res.json(f);
  } catch (e) { console.error("day close:", e.code, e.message); return res.status(500).json({ message: "Server error" }); }
});

// GET /day-close/history   -> the last 30 closed days (and the reopened ones)
router.get("/day-close/history", authenticateToken, async (req, res) => {
  try {
    const r = await pool.query(
      `SELECT d.id, to_char(d.close_date, 'YYYY-MM-DD') AS date, d.expected_cash::float AS expected, d.counted_cash::float AS counted, d.difference::float AS difference, d.is_active AS "isActive",
              d.closed_at AS "closedAt", trim(concat(u.first_name, ' ', u.last_name)) AS "closedBy", COALESCE(d.note, '') AS note, COALESCE(d.reopen_reason, '') AS "reopenReason",
              d.cash_moved::float AS moved, COALESCE(d.moved_to, '') AS "movedTo"
         FROM day_close d LEFT JOIN admin_user u ON u.id = d.closed_by ORDER BY d.close_date DESC, d.id DESC LIMIT 30`);
    return res.json(r.rows);
  } catch (e) { console.error("day close history:", e.code, e.message); return res.status(500).json({ message: "Server error" }); }
});

// POST /day-close  { date, openingCash, countedCash, note? }   (the expected cash is worked out here, never taken from the screen)
router.post("/day-close", authenticateToken, async (req, res) => {
  const b = req.body || {};
  const date = dateOk(b.date);
  if (!date) return res.status(400).json({ message: "Select the date" });
  const opening = money(b.openingCash ?? 0), counted = money(b.countedCash);
  if (Number.isNaN(opening)) return res.status(400).json({ message: "Enter the opening cash" });
  if (b.countedCash === undefined || b.countedCash === null || String(b.countedCash).trim() === "" || Number.isNaN(counted)) return res.status(400).json({ message: "Enter the cash you counted" });
  // the cash taken out of the drawer: one or more parts { accountId?, to?, amount } (an account of Finance > Bank Accounts, or a typed name). The old single movedCash / movedAccountId / movedTo still works.
  let parts = Array.isArray(b.moves) ? b.moves : (b.movedCash !== undefined && b.movedCash !== null && String(b.movedCash).trim() !== "" ? [{ amount: b.movedCash, accountId: b.movedAccountId, to: b.movedTo }] : []);
  parts = parts.filter((p) => p && Number(p.amount) > 0);
  if (parts.length > 10) return res.status(400).json({ message: "Too many accounts (10 at most)" });
  const split = [];
  for (const p of parts) {
    const amt = money(p.amount);
    if (Number.isNaN(amt) || !(amt > 0)) return res.status(400).json({ message: "Enter a valid amount for the cash moved out" });
    const aid = p.accountId ? toInt(p.accountId) : NaN;
    split.push({ amount: amt, accountId: Number.isInteger(aid) ? aid : null, to: clean(p.to)?.slice(0, 120) || null });
  }
  const moved = r2(split.reduce((a, x) => a + x.amount, 0));
  let movedTo = null, movedAcc = null;
  try {
    for (const x of split) {
      if (x.accountId) {
        const a = (await pool.query("SELECT bank_name || CASE WHEN account_no IS NOT NULL THEN ' - ' || account_no ELSE '' END AS label FROM bank_account WHERE id = $1", [x.accountId]).catch(() => ({ rows: [] }))).rows[0];
        if (!a) return res.status(400).json({ message: "The account the cash was moved to was not found" });
        x.to = String(a.label).slice(0, 120);
      } else if (!x.to) return res.status(400).json({ message: "Select the account (or write where) for every amount moved out" });
    }
    if (split.length) { movedTo = (split.length === 1 ? split[0].to : split.map((x) => `${x.to}: ${fmtMoney(x.amount)}`).join("; ")).slice(0, 500); movedAcc = split.length === 1 ? split[0].accountId : null; }
    const future = (await pool.query("SELECT $1::date > CURRENT_DATE + 1 AS f", [date])).rows[0].f;
    if (future) return res.status(400).json({ message: "A day that has not come yet cannot be closed" });
    const f = await dayFigures(pool, date);
    if (f.close) return res.status(409).json({ message: "This day is already closed" });
    if (moved > r2(opening + f.cash.received - f.cash.refunded) + 0.004) return res.status(400).json({ message: "The cash moved out is more than the cash that was in the drawer" });
    const expected = r2(opening + f.cash.received - f.cash.refunded - moved), diff = r2(counted - expected);
    const note = clean(b.note)?.slice(0, 500) || null;
    if (Math.abs(diff) > 0.004 && !note) return res.status(400).json({ message: `The counted cash is ${diff < 0 ? "short" : "over"} by Rs. ${Math.abs(diff).toFixed(2)}: write a note` });
    await pool.query(   // the unique index (one open record per day) stops two people closing the same day at once
      `INSERT INTO day_close (close_date, opening_cash, cash_received, cash_refunded, expected_cash, counted_cash, difference, note, snapshot, closed_by, cash_moved, moved_to, moved_account_id, moved_split) VALUES ($1::date, $2, $3, $4, $5, $6, $7, $8, $9::jsonb, $10, $11, $12, $13, $14::jsonb)`,
      [date, opening, f.cash.received, f.cash.refunded, expected, counted, diff, note, JSON.stringify({ methods: f.methods, onCredit: f.onCredit, exchange: f.exchange, sales: f.sales, returns: f.returns, moved }), currentUserId(req), moved, moved > 0 ? movedTo : null, Number.isInteger(movedAcc) ? movedAcc : null, moved > 0 ? JSON.stringify(split) : null]);
    return res.status(201).json({ ok: true, ...(await dayFigures(pool, date)) });
  } catch (e) {
    if (e.code === "23505") return res.status(409).json({ message: "This day is already closed" });
    console.error("day close save:", e.code, e.message);
    return res.status(500).json({ message: "Server error" });
  }
});

// POST /day-close/:id/reopen  { reason }   (the old record stays in the history)
router.post("/day-close/:id/reopen", authenticateToken, async (req, res) => {
  const id = toInt(req.params.id), reason = clean(req.body?.reason);
  if (!Number.isInteger(id) || id <= 0) return res.status(400).json({ message: "Invalid day close" });
  if (!reason || reason.length < 3) return res.status(400).json({ message: "Write the reason for reopening" });
  try {
    if (!(await permsOf(req)).reopen) return res.status(403).json({ message: "You do not have permission to reopen a closed day" });
    const r = await pool.query("UPDATE day_close SET is_active = false, reopened_by = $2, reopened_at = now(), reopen_reason = $3 WHERE id = $1 AND is_active RETURNING to_char(close_date, 'YYYY-MM-DD') AS date", [id, currentUserId(req), reason.slice(0, 300)]);
    if (!r.rowCount) return res.status(404).json({ message: "This day is not closed" });
    return res.json({ ok: true, ...(await dayFigures(pool, r.rows[0].date)) });
  } catch (e) { console.error("day close reopen:", e.code, e.message); return res.status(500).json({ message: "Server error" }); }
});

// ---------- Sales report ----------
// GET /report?from=YYYY-MM-DD&to=YYYY-MM-DD&type=ALL|SALE|JOB&q=   -> everything the Sales Report page shows (one request)
//   Sales = invoices made in the range (before returns); Returns = returns made in the range; Received = payments dated in the range
//   (credit is not money received, an exchange credit is not cash); Outstanding = what is still unpaid on the invoices (not limited to the range).
router.get("/report", authenticateToken, async (req, res) => {
  const ok = (v) => (/^\d{4}-\d{2}-\d{2}$/.test(String(v || "")) ? String(v) : null);
  const today = new Date().toISOString().slice(0, 10);
  let from = ok(req.query.from) || today, to = ok(req.query.to) || today;
  if (from > to) [from, to] = [to, from];
  if ((new Date(to) - new Date(from)) / 86400000 > 366) return res.status(400).json({ message: "Select a range of one year or less" });
  const type = ["SALE", "JOB"].includes(req.query.type) ? req.query.type : "ALL";
  const q = String(req.query.q || "").trim().slice(0, 80) || null;
  const F = `${type === "SALE" ? "i.job_id IS NULL AND i.cancelled_job_id IS NULL" : type === "JOB" ? "(i.job_id IS NOT NULL OR i.cancelled_job_id IS NOT NULL)" : "TRUE"}
     AND ($1::text IS NULL OR i.invoice_no ILIKE '%' || $1 || '%' OR COALESCE(j.job_no, cj.job_no) ILIKE '%' || $1 || '%' OR COALESCE(j.reg_no, i.sale_reg_no) ILIKE '%' || $1 || '%' OR COALESCE(c.customer_name, i.sale_customer_name) ILIKE '%' || $1 || '%')`;
  const FROM = `FROM invoice i LEFT JOIN job j ON j.id = i.job_id LEFT JOIN job cj ON cj.id = i.cancelled_job_id LEFT JOIN customer c ON c.id = j.customer_id`;
  const GROSS = `(CASE WHEN i.gross_total = 0 THEN i.total + i.returned_amount ELSE i.gross_total END)`;
  const INV = `i.status <> 'CANCELLED' AND ${F} AND i.created_at::date BETWEEN $2::date AND $3::date`;
  const args = [q, from, to];
  try {
    const [sales, salesDay, payDay, retDay, methods, refunds, retSum, retReason, retList, parts, repairs, open, credit] = await Promise.all([
      pool.query(`SELECT COUNT(*)::int AS n, COALESCE(SUM(${GROSS}), 0)::float AS gross, COALESCE(SUM(i.tax_amount), 0)::float AS tax FROM invoice i LEFT JOIN job j ON j.id = i.job_id LEFT JOIN job cj ON cj.id = i.cancelled_job_id LEFT JOIN customer c ON c.id = j.customer_id WHERE ${INV}`, args),
      pool.query(`SELECT to_char(i.created_at::date, 'YYYY-MM-DD') AS d, COALESCE(SUM(${GROSS}), 0)::float AS v FROM invoice i LEFT JOIN job j ON j.id = i.job_id LEFT JOIN job cj ON cj.id = i.cancelled_job_id LEFT JOIN customer c ON c.id = j.customer_id WHERE ${INV} GROUP BY 1`, args),
      pool.query(`SELECT to_char(p.paid_at, 'YYYY-MM-DD') AS d, COALESCE(SUM(p.amount), 0)::float AS v FROM invoice_payment p JOIN invoice i ON i.id = p.invoice_id LEFT JOIN job j ON j.id = i.job_id LEFT JOIN job cj ON cj.id = i.cancelled_job_id LEFT JOIN customer c ON c.id = j.customer_id
                  WHERE p.voided_at IS NULL AND p.method NOT IN ('CREDIT', 'EXCHANGE') AND p.paid_at BETWEEN $2::date AND $3::date AND ${F} GROUP BY 1`, args),
      pool.query(`SELECT to_char(r.created_at::date, 'YYYY-MM-DD') AS d, COALESCE(SUM(r.total_value), 0)::float AS v FROM sales_return r JOIN invoice i ON i.id = r.invoice_id LEFT JOIN job j ON j.id = i.job_id LEFT JOIN job cj ON cj.id = i.cancelled_job_id LEFT JOIN customer c ON c.id = j.customer_id
                  WHERE r.created_at::date BETWEEN $2::date AND $3::date AND ${F} GROUP BY 1`, args),
      pool.query(`SELECT p.method, COUNT(*)::int AS n, COALESCE(SUM(p.amount), 0)::float AS v FROM invoice_payment p JOIN invoice i ON i.id = p.invoice_id LEFT JOIN job j ON j.id = i.job_id LEFT JOIN job cj ON cj.id = i.cancelled_job_id LEFT JOIN customer c ON c.id = j.customer_id
                  WHERE p.voided_at IS NULL AND p.paid_at BETWEEN $2::date AND $3::date AND ${F} GROUP BY p.method ORDER BY v DESC`, args),
      pool.query(`SELECT r.refund_method AS method, COUNT(*)::int AS n, COALESCE(SUM(r.refund_amount), 0)::float AS v FROM sales_return r JOIN invoice i ON i.id = r.invoice_id LEFT JOIN job j ON j.id = i.job_id LEFT JOIN job cj ON cj.id = i.cancelled_job_id LEFT JOIN customer c ON c.id = j.customer_id
                  WHERE r.refund_amount > 0 AND r.created_at::date BETWEEN $2::date AND $3::date AND ${F} GROUP BY r.refund_method`, args),
      pool.query(`SELECT COUNT(*)::int AS n, COALESCE(SUM(r.total_value), 0)::float AS value, COALESCE(SUM(r.refund_amount), 0)::float AS refunded, COALESCE(SUM(r.transfer_amount), 0)::float AS transferred,
                         COUNT(*) FILTER (WHERE r.kind = 'EXCHANGE')::int AS exchanges
                    FROM sales_return r JOIN invoice i ON i.id = r.invoice_id LEFT JOIN job j ON j.id = i.job_id LEFT JOIN job cj ON cj.id = i.cancelled_job_id LEFT JOIN customer c ON c.id = j.customer_id
                   WHERE r.created_at::date BETWEEN $2::date AND $3::date AND ${F}`, args),
      pool.query(`SELECT r.reason, COUNT(*)::int AS n, COALESCE(SUM(r.total_value), 0)::float AS v FROM sales_return r JOIN invoice i ON i.id = r.invoice_id LEFT JOIN job j ON j.id = i.job_id LEFT JOIN job cj ON cj.id = i.cancelled_job_id LEFT JOIN customer c ON c.id = j.customer_id
                  WHERE r.created_at::date BETWEEN $2::date AND $3::date AND ${F} GROUP BY r.reason ORDER BY v DESC`, args),
      pool.query(`SELECT r.return_no AS "returnNo", r.kind, r.reason, r.total_value::float AS value, r.refund_amount::float AS refund, to_char(r.created_at, 'YYYY-MM-DD HH24:MI') AS at, i.invoice_no AS "invoiceNo", 's' || i.id AS ref,
                         COALESCE(i.sale_customer_name, '') AS customer,
                         COALESCE((SELECT SUM(l.qty) FROM sales_return_line l WHERE l.return_id = r.id AND l.part_id IS NOT NULL AND NOT l.restock), 0)::float AS damaged
                    FROM sales_return r JOIN invoice i ON i.id = r.invoice_id LEFT JOIN job j ON j.id = i.job_id LEFT JOIN job cj ON cj.id = i.cancelled_job_id LEFT JOIN customer c ON c.id = j.customer_id
                   WHERE r.created_at::date BETWEEN $2::date AND $3::date AND ${F} ORDER BY r.id DESC LIMIT 15`, args),
      pool.query(`SELECT MIN(l.description) AS name, COALESCE(SUM(l.qty), 0)::float AS qty, COALESCE(SUM(l.amount - l.disc_amount), 0)::float AS amount,
                         COALESCE(SUM((SELECT COALESCE(SUM(rl.qty), 0) FROM sales_return_line rl WHERE rl.invoice_line_id = l.id)), 0)::float AS returned
                    FROM invoice_line l JOIN invoice i ON i.id = l.invoice_id LEFT JOIN job j ON j.id = i.job_id LEFT JOIN job cj ON cj.id = i.cancelled_job_id LEFT JOIN customer c ON c.id = j.customer_id
                   WHERE ${INV} AND l.kind = 'PART' AND l.amount > 0 GROUP BY COALESCE(l.part_id::text, l.description) ORDER BY amount DESC LIMIT 10`, args),
      pool.query(`SELECT MIN(l.description) AS name, COALESCE(SUM(l.qty), 0)::float AS qty, COALESCE(SUM(l.amount - l.disc_amount), 0)::float AS amount, 0::float AS returned
                    FROM invoice_line l JOIN invoice i ON i.id = l.invoice_id LEFT JOIN job j ON j.id = i.job_id LEFT JOIN job cj ON cj.id = i.cancelled_job_id LEFT JOIN customer c ON c.id = j.customer_id
                   WHERE ${INV} AND l.kind NOT IN ('PART', 'WARRANTY') AND l.amount > 0 GROUP BY l.description ORDER BY amount DESC LIMIT 10`, args),
      pool.query(`SELECT COUNT(*)::int AS n, COALESCE(SUM(i.total - i.paid_amount), 0)::float AS v FROM invoice i LEFT JOIN job j ON j.id = i.job_id LEFT JOIN job cj ON cj.id = i.cancelled_job_id LEFT JOIN customer c ON c.id = j.customer_id
                  WHERE i.status IN ('UNPAID', 'PARTIAL') AND i.total - i.paid_amount > 0.004 AND ${F}`, [q]),
      pool.query(`SELECT i.invoice_no AS "invoiceNo", CASE WHEN i.job_id IS NULL THEN 's' || i.id ELSE i.job_id::text END AS ref, COALESCE(c.customer_name, i.sale_customer_name, '') AS customer,
                         (i.total - i.paid_amount)::float AS balance, to_char(d.due, 'YYYY-MM-DD') AS due, GREATEST(0, CURRENT_DATE - d.due)::int AS "overdueDays"
                    FROM invoice i LEFT JOIN job j ON j.id = i.job_id LEFT JOIN job cj ON cj.id = i.cancelled_job_id LEFT JOIN customer c ON c.id = j.customer_id
                    JOIN LATERAL (SELECT MIN(cp.due_date) AS due FROM invoice_payment cp WHERE cp.invoice_id = i.id AND cp.method = 'CREDIT' AND cp.voided_at IS NULL) d ON d.due IS NOT NULL
                   WHERE i.status IN ('UNPAID', 'PARTIAL') AND i.total - i.paid_amount > 0.004 AND ${F} ORDER BY d.due LIMIT 15`, [q]),
    ]);
    // one row per day of the range (days without anything show 0)
    const byDay = new Map();
    for (let d = new Date(from + "T00:00:00Z"); d.toISOString().slice(0, 10) <= to; d = new Date(d.getTime() + 86400000)) byDay.set(d.toISOString().slice(0, 10), { d: d.toISOString().slice(0, 10), sales: 0, received: 0, returns: 0 });
    for (const r of salesDay.rows) if (byDay.has(r.d)) byDay.get(r.d).sales = r2(r.v);
    for (const r of payDay.rows) if (byDay.has(r.d)) byDay.get(r.d).received = r2(r.v);
    for (const r of retDay.rows) if (byDay.has(r.d)) byDay.get(r.d).returns = r2(r.v);
    const pm = methods.rows, rf = refunds.rows;
    const sumM = (m) => r2(pm.filter((x) => x.method === m).reduce((a, x) => a + x.v, 0));
    const received = r2(pm.filter((x) => x.method !== "CREDIT" && x.method !== "EXCHANGE").reduce((a, x) => a + x.v, 0));
    const refunded = r2(rf.reduce((a, x) => a + x.v, 0));
    const rs = retSum.rows[0];
    return res.json({
      range: { from, to, type, q: q || "" },
      summary: { invoices: sales.rows[0].n, sales: r2(sales.rows[0].gross), tax: r2(sales.rows[0].tax), returns: r2(rs.value), netSales: r2(sales.rows[0].gross - rs.value),
                 received, refunded, netReceived: r2(received - refunded), cashInDrawer: r2(sumM("CASH") - r2(rf.filter((x) => x.method === "CASH").reduce((a, x) => a + x.v, 0))),
                 onCredit: sumM("CREDIT"), outstanding: r2(open.rows[0].v), outstandingCount: open.rows[0].n },
      days: [...byDay.values()],
      methods: [...new Set([...pm.map((x) => x.method), ...rf.map((x) => x.method)])].filter((m) => m !== "CREDIT" && m !== "EXCHANGE").map((m) => ({ method: m, n: pm.find((x) => x.method === m)?.n || 0, received: pm.find((x) => x.method === m)?.v || 0, refunded: r2(rf.filter((y) => y.method === m).reduce((a, y) => a + y.v, 0)) })).sort((a, b) => b.received - a.received),
      credit: { given: sumM("CREDIT"), exchange: sumM("EXCHANGE") },
      returns: { n: rs.n, value: r2(rs.value), refunded: r2(rs.refunded), transferred: r2(rs.transferred), exchanges: rs.exchanges, byReason: retReason.rows, recent: retList.rows },
      topParts: parts.rows, topRepairs: repairs.rows, overdue: credit.rows,
    });
  } catch (e) { console.error("sales report:", e.code, e.message); return res.status(500).json({ message: "Server error" }); }
});

module.exports = router;
module.exports.createInvoice = createInvoice;
module.exports.replaceLines = replaceLines;
module.exports.recalc = recalc;
module.exports.rootJobId = rootJobId;
module.exports.linkedIds = linkedIds;