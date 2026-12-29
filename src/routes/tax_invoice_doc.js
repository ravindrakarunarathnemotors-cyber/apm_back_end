// The TAX INVOICE form (boxes, items table, VAT rows, amount in words, signatures). Used by invoice_doc.js (the customer link page).
// The same layout is in InvoiceModal.jsx (Print / Download PDF): keep the two in step.
// ---- TAX INVOICE layout (the VAT tax invoice form): boxes, items table, VAT rows, amount in words, signatures ----
// d = { invoiceNo, date (mm/dd/yyyy), supplier? ({ tin, name, address, reg, tel } from Settings > Tax & invoice), purchaserTin, purchaserName, purchaserAddress, purchaserTel, vehicleNo, odo, place, lines: [{ description, qty, unitPrice, discAmount, net }],
//       subTotal?, discount?, discountType? ("10%" or "LKR"), supply, vatPercent, vat, returned, total, mode }
const TX_SUPPLIER = { tin: "9990000", name: "A S P Trust Investment (Pvt) Ltd", address: "No 188/1/A ,Edithland , Wilimbula , Henegama.", reg: "PV 123959", tel: "+94778710500" };
const txNum = (n) => (Math.abs(Number(n) || 0) < 0.005 ? "-" : Number(n).toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 }));
const txWords = (amount) => {
  const ones = ["", "One", "Two", "Three", "Four", "Five", "Six", "Seven", "Eight", "Nine", "Ten", "Eleven", "Twelve", "Thirteen", "Fourteen", "Fifteen", "Sixteen", "Seventeen", "Eighteen", "Nineteen"];
  const tens = ["", "", "Twenty", "Thirty", "Forty", "Fifty", "Sixty", "Seventy", "Eighty", "Ninety"];
  const below1000 = (n) => [n >= 100 ? `${ones[Math.floor(n / 100)]} Hundred` : "", n % 100 >= 20 ? `${tens[Math.floor((n % 100) / 10)]}${n % 10 ? ` ${ones[n % 10]}` : ""}` : (n % 100 ? ones[n % 100] : "")].filter(Boolean).join(" ");
  const say = (n) => { if (n === 0) return "Zero"; const parts = []; for (const [v, w] of [[1e9, "Billion"], [1e6, "Million"], [1e3, "Thousand"]]) { if (n >= v) { parts.push(`${below1000(Math.floor(n / v))} ${w}`); n %= v; } } if (n > 0) parts.push(below1000(n)); return parts.join(" "); };
  const total = Math.round(Math.abs(Number(amount) || 0) * 100), rs = Math.floor(total / 100), cents = total % 100;
  return `${say(rs)}${cents ? ` and ${say(cents)} Cents` : ""} Only.`;
};
const TX_CSS = (fs) => `.tx{font-family:Calibri,Carlito,Arial,sans-serif;color:#000;font-size:${fs};line-height:1.35}
.tx table{border-collapse:collapse;width:100%}.tx td,.tx th{padding:0;vertical-align:middle;background:none}
.tx .ttl{text-align:center;margin:.2em 0 1em}.tx .ttl span{display:inline-block;background:#f00;color:#fff;font:700 1.9em/1.3 "Times New Roman",Times,serif;padding:0 1.7em;-webkit-print-color-adjust:exact;print-color-adjust:exact}
.tx .rw{margin-bottom:.9em;table-layout:fixed}.tx .rw .gap{width:4%}
.tx .bx{border:.22em solid #000;padding:.28em .55em;font-weight:700;vertical-align:top;height:2.2em}
.tx .kv{display:flex;gap:.3em;line-height:1.6}.tx .kv .k{flex:none;min-width:8.6em}.tx .kv .v{flex:1;min-width:0;word-break:break-word}
.tx table.it{table-layout:fixed;border:.22em solid #000;margin-top:1.1em}
.tx table.it th,.tx table.it td{border:.2em solid #000;padding:.25em .35em;text-align:center}
.tx table.it th{font-weight:700;font-size:.9em;line-height:1.2;height:3.4em}.tx table.it th.i{font-style:italic}
.tx table.it td.l{text-align:left;font-weight:700}.tx table.it td.r{text-align:right;font-weight:700}.tx table.it td.n{font-weight:700;color:#1f2a6b}
.tx table.it tbody td{height:2em}.tx .dty{font-size:.8em;font-weight:400;line-height:1.1}
.tx table.it td.lab{text-align:left;font-weight:400;font-size:1.02em;height:2.3em;padding-left:.35em}.tx table.it td.val{text-align:right;font-weight:700}
.tx table.it td.tot{background:#d9d9d9;-webkit-print-color-adjust:exact;print-color-adjust:exact}
.tx .sg{margin-top:4.5em;page-break-inside:avoid}.tx .sg td{width:50%;text-align:center;font-weight:700;font-size:.95em}.tx .sg .ln{border-top:.15em dotted #000;margin:0 12% .35em}`;
const taxInvoiceHtml = (d, esc) => {
  const S = { ...TX_SUPPLIER, ...Object.fromEntries(Object.entries(d.supplier || {}).filter(([, v]) => String(v || "").trim())) };   // the details from Settings > Tax & invoice (blank = the default above)
  const kv = (k, v) => `<div class="kv"><span class="k">${k}</span><span class="v">: ${esc(v ?? "")}</span></div>`;
  const rows = d.lines.map((l, n) => { const q = Number(l.qty) || 0; const un = q ? (Number(l.net) || 0) / q : 0;
    return `<tr><td class="n">${n + 1}</td><td class="l">${esc(l.description)}</td><td>${esc(l.qty)}</td><td class="r">${txNum(l.unitPrice)}</td><td>${Number(l.discAmount) > 0 ? `${txNum(l.discAmount)}<div class="dty">${l.discMode === "PERCENT" ? `${esc(l.discValue)}%` : "LKR"}</div>` : "0.00"}</td><td class="r">${txNum(un)}</td><td class="r">${txNum(l.netEx ?? l.net)}</td></tr>`; });
  while (rows.length < 8) rows.push(`<tr><td class="n">&nbsp;</td><td></td><td></td><td></td><td>0.00</td><td class="r">-</td><td class="r">-</td></tr>`);
  const tr = (label, val, cls = "") => `<tr><td class="lab" colspan="6">${label}</td><td class="val ${cls}">${val}</td></tr>`;
  return `<div class="tx">
<div class="ttl"><span>TAX INVOICE</span></div>
<table class="rw"><tr><td class="bx">${kv("Date of Invoice", d.date)}</td><td class="gap"></td><td class="bx">${kv("Tax Invoice No", d.invoiceNo)}</td></tr></table>
<table class="rw"><tr><td class="bx">${kv("Supplier's TIN", S.tin)}${kv("Supplier's Name", S.name)}${kv("Address", S.address)}${kv("Business Reg", S.reg)}${kv("Tele No", S.tel)}</td><td class="gap"></td>
<td class="bx">${kv("Purchaser's TIN", d.purchaserTin || "")}${kv("Purchaser's Name", d.purchaserName)}${kv("Address", d.purchaserAddress)}<div class="kv">&nbsp;</div>${kv("Tele No", d.purchaserTel)}</td></tr></table>
<table class="rw"><tr><td class="bx">${kv("Vehicle No", d.vehicleNo)}</td><td class="gap"></td><td class="bx">${kv("Odo Meter", /^\d+(\.\d+)?$/.test(String(d.odo ?? "").trim()) ? `${String(d.odo).trim()} km` : d.odo)}</td></tr></table>
<table class="rw"><tr><td class="bx">${kv("Date of Supply", d.date)}</td><td class="gap"></td><td class="bx">${kv("Place of Supply", d.place)}</td></tr></table>
<table class="it"><colgroup><col style="width:9%"/><col style="width:33%"/><col style="width:9%"/><col style="width:14%"/><col style="width:9%"/><col style="width:13%"/><col style="width:13%"/></colgroup>
<thead><tr><th>Reference</th><th class="i">Description of Goods or Services</th><th class="i">Quantity</th><th class="i">Unit Price<br/>(Rs.)</th><th>Discount</th><th class="i">Unit Price<br/>(Discounted)<br/>(Rs.)</th><th class="i">Amount<br/>Excluding<br/>VAT (Rs.)</th></tr></thead>
<tbody>${rows.join("")}</tbody>
<tfoot>${Number(d.discount) > 0 ? `${tr("Sub Total:", txNum(d.subTotal))}${tr(`Discount (${esc(d.discountType)})`, `- ${txNum(d.discount)}`)}` : ""}${tr("Total Value of Supply:", txNum(d.supply))}${tr(`VAT Amount (Total Value of Supply ${esc(d.vatPercent)} % )`, txNum(d.vat))}${Number(d.returned) > 0 ? tr("Returned items", `- ${txNum(d.returned)}`) : ""}${tr("Total Amount including VAT:", txNum(d.total), "tot")}
<tr><td class="lab" colspan="7">Total Amount in Words :${esc(txWords(d.total))}</td></tr><tr><td class="lab" colspan="7">Mode of Payment : ${esc(d.mode)}</td></tr></tfoot></table>
<table class="sg"><tr><td><div class="ln"></div>Customer Signature</td><td><div class="ln"></div>Supplier Signature</td></tr></table>
</div>`;
};

module.exports = { taxInvoiceHtml, TX_CSS, txWords };