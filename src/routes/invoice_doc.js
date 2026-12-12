// The invoice the customer opens from the SMS link, laid out on the company letterhead (A4).
// Used by invoice.routes.js -> invoiceDocHtml():  return require("./invoice_doc")(v, row, esc, lkr);
// The letterhead picture (header with the contact bar, footer bar and the watermark) is invoice_letterhead.jpg in this same folder.
// It is read once and put into the page, so the invoice has no other file to load. Replace the picture to change the letterhead (keep the A4 proportions).
// The page is plain HTML + CSS (no script): it scales to the phone width, and prints / "Save as PDF" as A4 with the letterhead on every page.
const fs = require("node:fs");
const path = require("node:path");

const readBg = (file) => { try { return `data:image/jpeg;base64,${fs.readFileSync(path.join(__dirname, file)).toString("base64")}`; } catch (e) { console.error(`invoice letterhead picture (${file}) not found:`, e.message); return ""; } };
const BG_SERVICE = readBg("invoice_letterhead.jpg");        // service invoice: Karunarathne Auto Zone letterhead
const BG_TAX = readBg("invoice_letterhead_tax.jpg");        // tax invoice: ASP Trust Investment letterhead (header only, ~22% of the page)

const { taxInvoiceHtml, TX_CSS } = require("./tax_invoice_doc");
const dateOf = (d) => String(d instanceof Date ? d.toISOString() : d || "").slice(0, 10);

module.exports = function invoiceDocHtml(v, row, esc, lkr) {
  const I = v.invoice, doc = I.doc || {};
  const taxLH = Boolean(I.taxEnabled) && Boolean(BG_TAX);
  const BG = taxLH ? BG_TAX : BG_SERVICE;
  const pays = (v.payments || []).filter((p) => !p.voidedAt);
  const stamp = I.returnedAmount > 0 && I.total <= 0.005 ? "RETURNED" : I.status === "PAID" ? "PAID" : I.status === "PARTIAL" ? "PARTLY PAID" : I.status === "CANCELLED" ? "CANCELLED" : "UNPAID";
  // Labour and Spare parts & items (spare parts, third-party quotes) in their own sections with a sub total; one kind only = no headings
  const rowOf = (l, n) =>
    `<tr><td class="n">${n + 1}</td><td>${esc(l.description)}${l.returnedQty > 0 ? `<div class="sm">Returned ${l.returnedQty} of ${l.qty}</div>` : ""}</td><td class="r">${l.qty}</td><td class="r">${lkr(l.unitPrice)}</td><td class="r hd">${l.discAmount > 0 ? `- ${lkr(l.discAmount)}<span class="sm"> (${l.discMode === "PERCENT" ? `${l.discValue}%` : "LKR"})</span>` : ""}</td><td class="r b">${lkr(l.net)}</td></tr>`;
  const GR = [["LABOUR", "Labour"], ["ITEMS", "Spare parts & items"], ["OTHER", "Other"]];
  const grp = GR.map(([id, title]) => ({ title, items: v.lines.map((l, n) => ({ l, n })).filter((x) => (x.l.kind === "LABOUR" ? "LABOUR" : x.l.kind === "PART" || x.l.kind === "QUOTE" ? "ITEMS" : "OTHER") === id) })).filter((x) => x.items.length);
  const lines = grp.length < 2 ? v.lines.map((l, n) => rowOf(l, n)).join("")
    : grp.map((x) => `<tr class="grp"><td colspan="6">${x.title}</td></tr>${x.items.map(({ l, n }) => rowOf(l, n)).join("")}`).join("");
  const sums = [["Subtotal", lkr(I.subtotal)], I.lineDiscount > 0 ? ["Item discounts", `- ${lkr(I.lineDiscount)}`] : null, I.discountAmount > 0 ? [`Discount (${I.discountMode === "PERCENT" ? `${I.discountValue}%` : "LKR"})`, `- ${lkr(I.discountAmount)}`] : null, I.taxEnabled ? [`VAT ${I.taxPercent}%`, lkr(I.taxAmount)] : null, I.returnedAmount > 0 ? ["Returned items", `- ${lkr(I.returnedAmount)}`] : null]
    .filter(Boolean).map(([a, b]) => `<div class="s"><span>${a}</span><span>${b}</span></div>`).join("");
  const payHtml = pays.length ? `<h3>Payments</h3>${pays.map((p) => `<div class="s"><span>${esc(p.paidAt)} · ${p.method === "EXCHANGE" ? "Exchange credit" : esc(String(p.method).charAt(0) + String(p.method).slice(1).toLowerCase())}${p.reference ? ` · ${esc(p.reference)}` : ""}</span><b>${lkr(p.amount)}</b></div>`).join("")}` : "";
  const retHtml = (v.returns || []).length ? `<h3>Returns</h3>${v.returns.map((r) => `<div class="s"><span>${esc(r.returnNo)} · ${esc(dateOf(r.createdAt))} · ${r.kind === "EXCHANGE" ? "Exchange" : "Return"}${r.exchangeInvoiceNo ? ` (new invoice ${esc(r.exchangeInvoiceNo)})` : ""}</span><b>- ${lkr(r.totalValue)}</b></div>${(r.lines || []).map((x) => `<div class="sm">${x.qty} x ${esc(x.description)}</div>`).join("")}${r.refundAmount > 0 ? `<div class="sm">Money given back: ${lkr(r.refundAmount)}</div>` : ""}`).join("")}` : "";
  const bank = doc.bank && I.balance > 0 ? `<h3>Bank details</h3><div class="sm">${esc(doc.bank.name || "")} · ${esc(doc.bank.accountName || "")} · ${esc(doc.bank.accountNo || "")}${doc.bank.branch ? ` · ${esc(doc.bank.branch)}` : ""}</div>` : "";

  return `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${esc(I.invoiceNo)}</title><style>
/* u = 1% of the page width (the page is the phone width, at most 794px = A4 on screen; exactly 210mm when printed) */
:root{--u:calc(min(100vw,794px)/100);--red:#d90000;--ink:#111}
@page{size:A4;margin:0}
@media print{:root{--u:calc(210mm/100)}}
*{box-sizing:border-box}
html,body{margin:0;background:#e9e9ec;-webkit-print-color-adjust:exact;print-color-adjust:exact}
@media print{html,body{background:#fff}}
body{color:var(--ink);font:calc(var(--u)*1.75)/1.45 system-ui,'Segoe UI',Arial,sans-serif}
.sheet{width:calc(var(--u)*100);margin:0 auto;background:#fff ${BG ? `url(${BG}) top center/100% calc(var(--u)*141.4) repeat-y` : "none"};min-height:calc(var(--u)*141.4);box-shadow:0 2px 14px rgba(0,0,0,.18)}
@media print{.sheet{box-shadow:none;margin:0}}
${BG ? "" : ".sheet{border-top:calc(var(--u)*2) solid var(--red);border-bottom:calc(var(--u)*1.5) solid #111}"}
table.frame{width:100%;border-collapse:collapse}
.frame>thead>tr>td{height:calc(var(--u)*${BG ? (taxLH ? 23 : 18) : 4});padding:0}
.frame>tfoot>tr>td{height:calc(var(--u)*${BG ? (taxLH ? 6 : 8.5) : 3});padding:0}
.frame>tbody>tr>td{padding:0 calc(var(--u)*5)}
.head{display:flex;justify-content:space-between;align-items:flex-start;gap:calc(var(--u)*2);margin-bottom:calc(var(--u)*2)}
.head h1{margin:0;font-size:calc(var(--u)*3.6);letter-spacing:.14em;line-height:1;color:var(--ink)}
.head .no{margin-top:calc(var(--u)*.8);font-size:calc(var(--u)*2);font-weight:700;color:var(--red)}
.stamp{display:inline-block;padding:calc(var(--u)*.3) calc(var(--u)*2);border:calc(var(--u)*.3) solid #15803d;color:#15803d;font-weight:800;border-radius:calc(var(--u)*.8);letter-spacing:.08em;font-size:calc(var(--u)*1.8);transform:rotate(-4deg)}
.stamp.RETURNED{border-color:#6b7280;color:#6b7280}.stamp.UNPAID,.stamp.CANCELLED{border-color:#b91c1c;color:#b91c1c}.stamp.PARTLY{border-color:#d97706;color:#b45309}
.meta{display:grid;grid-template-columns:repeat(4,1fr);gap:calc(var(--u)*1.5);padding:calc(var(--u)*1.4) 0;border-top:calc(var(--u)*.25) solid var(--red);border-bottom:calc(var(--u)*.15) solid #ccc;margin-bottom:calc(var(--u)*2)}
.meta span{display:block;font-size:calc(var(--u)*1.25);text-transform:uppercase;letter-spacing:.08em;color:#777}
.meta b{font-size:calc(var(--u)*1.85);word-break:break-word}
table.items{width:100%;border-collapse:collapse}
.items th{background:var(--ink);color:#fff;text-align:left;font-size:calc(var(--u)*1.35);text-transform:uppercase;letter-spacing:.06em;padding:calc(var(--u)*.7) calc(var(--u)*1.1);box-shadow:inset 0 calc(var(--u)*-.3) 0 var(--red)}
.items td{padding:calc(var(--u)*.55) calc(var(--u)*1.1);line-height:1.3;border-bottom:1px solid #e3e3e3;vertical-align:top}
.items tr.grp td{background:#eef0f3;font-weight:800;letter-spacing:.06em;text-transform:uppercase;font-size:calc(var(--u)*1.35);padding:calc(var(--u)*.8) calc(var(--u)*1.1)}
.items tr{page-break-inside:avoid}
.r{text-align:right;white-space:nowrap}.b{font-weight:700}.n{color:#888;width:calc(var(--u)*3.4)}
.tot{margin:calc(var(--u)*2) 0 0 auto;width:calc(var(--u)*42);page-break-inside:avoid}
.s{display:flex;justify-content:space-between;gap:calc(var(--u)*2);padding:calc(var(--u)*.35) 0}
.grand{display:flex;justify-content:space-between;border-top:calc(var(--u)*.3) solid var(--ink);margin-top:calc(var(--u)*.8);padding:calc(var(--u)*.8) 0 calc(var(--u)*.4);font-size:calc(var(--u)*2.3);font-weight:800}
.due{color:#b91c1c}
h3{margin:calc(var(--u)*2.6) 0 calc(var(--u)*.8);font-size:calc(var(--u)*1.5);text-transform:uppercase;letter-spacing:.1em;color:var(--red);page-break-after:avoid}
.sm{font-size:calc(var(--u)*1.5);color:#555}
.note{margin-top:calc(var(--u)*2);border-top:1px solid #ddd;padding-top:calc(var(--u)*1.2)}
.thanks{margin-top:calc(var(--u)*3);text-align:center;color:#666;font-size:calc(var(--u)*1.5);letter-spacing:.06em}
@media(max-width:560px){.hd{display:none}.meta{grid-template-columns:repeat(2,1fr)}.tot{width:calc(var(--u)*60)}}
@media print{.hd{display:table-cell !important}.meta{grid-template-columns:repeat(4,1fr) !important}.tot{width:calc(var(--u)*42) !important}}
${taxLH ? TX_CSS("calc(var(--u)*1.45)") : ""}
</style></head><body><div class="sheet"><table class="frame"><thead><tr><td></td></tr></thead><tfoot><tr><td></td></tr></tfoot><tbody><tr><td>
${taxLH ? taxInvoiceHtml({
  invoiceNo: I.invoiceNo, date: (([y, m, d]) => `${m}/${d}/${y}`)(dateOf(I.createdAt).split("-")), supplier: I.supplier,
  purchaserTin: I.taxDetails?.buyerTin, purchaserName: I.taxDetails?.buyerName || row.customer, purchaserAddress: I.taxDetails?.buyerAddress, purchaserTel: I.taxDetails?.buyerTel || row.phone, vehicleNo: row.reg,
  odo: I.taxDetails?.odo || (row.mileage ? String(row.mileage) : ""), place: I.taxDetails?.place,
  lines: v.lines, subTotal: Math.round(((I.subtotal || 0) - (I.lineDiscount || 0)) * 100) / 100, discount: I.discountAmount, discountType: I.discountMode === "PERCENT" ? `${I.discountValue}%` : "LKR", supply: Math.round(((I.total || 0) - (I.taxAmount || 0) + (I.returnedAmount || 0)) * 100) / 100, vatPercent: I.taxPercent, vat: I.taxAmount, returned: I.returnedAmount, total: I.total,
  mode: [...new Set(pays.filter((p) => p.method !== "CREDIT").map((p) => String(p.method || "").replace(/_/g, " ").toLowerCase().replace(/^./, (c) => c.toUpperCase())))].join(", ") || "CREDIT",
}, esc) : `<div class="head"><div><h1>${I.taxEnabled ? "TAX INVOICE" : "INVOICE"}</h1><div class="no">${esc(I.invoiceNo)}</div>${I.vatRegNo ? `<div class="sm">VAT Reg. No: ${esc(I.vatRegNo)}</div>` : ""}</div><div class="stamp ${stamp.split(" ")[0]}">${stamp}</div></div>
<div class="meta"><div><span>Bill to</span><b>${esc(row.customer || "")}</b></div><div><span>Vehicle</span><b>${esc(row.reg || "-")}</b></div><div><span>Date</span><b>${esc(dateOf(I.createdAt))}</b></div>${row.jobNo ? `<div><span>Job</span><b>${esc(row.jobNo)}</b></div>` : ""}</div>
${(v.linkedJobs || []).length ? `<div class="sm" style="margin:calc(var(--u)*-1) 0 calc(var(--u)*2)">Linked jobs: ${esc(v.linkedJobs.map((l) => `${l.jobNo}${l.department ? ` (${l.department})` : ""}`).join(", "))}</div>` : ""}
<table class="items"><thead><tr><th>#</th><th>Item</th><th class="r">Qty</th><th class="r">Unit price</th><th class="r hd">Discount</th><th class="r">Amount</th></tr></thead><tbody>${lines}</tbody></table>
<div class="tot">${sums}<div class="grand"><span>Total</span><span>${lkr(I.total)}</span></div><div class="s"><span>Paid</span><span>${lkr(I.paidAmount)}</span></div><div class="s b ${I.balance > 0 ? "due" : ""}"><span>Balance</span><span>${lkr(I.balance)}</span></div></div>
${payHtml}${retHtml}
${I.notes ? `<div class="note sm">${esc(I.notes)}</div>` : ""}${bank}
${doc.footerNote ? `<div class="note sm">${esc(doc.footerNote)}</div>` : ""}
<div class="thanks">Thank you for choosing KARUNARATHNE AUTO ZONE</div>`}
</td></tr></tbody></table></div></body></html>`;
};