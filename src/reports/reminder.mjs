// Priminimas skolininkui: a customer's overdue invoices on a date, with late-payment interest (delspinigiai) at the
// daily rate of the agreement, as figures, as the text of a letter and as a PDF. Nothing is posted and nothing is sent.
import path from 'node:path';
import PDFDocument from 'pdfkit';
import {ROOT} from '../config.mjs';
import {money} from '../lib/money.mjs';
import {invoiceBalances} from '../ledger/balances.mjs';
import {fmtAmount} from './statement-pdf.mjs';

const days = (a, b) => Math.round((Date.parse(b) - Date.parse(a)) / 86400000);
const day = (v) => String(v).slice(0, 10);

/** rate – per cent a day (e.g. "0.02"); "0" leaves interest out. Interest is counted on what is still unpaid. */
export async function debtReminder(db, {counterparty, asOf, rate = '0', payBy}) {
  const cp = (await db.query('SELECT * FROM counterparties WHERE id=$1', [counterparty])).rows[0];
  if (!cp) return null;
  const r = Number(String(rate).replace(',', '.'));
  const pct = Number.isFinite(r) && r >= 0 && r <= 1 ? r : 0;
  const lines = (await invoiceBalances(db, {register: 'sales', asOf, openOnly: true, counterpartyId: cp.id, limit: 5000}))
    .filter((i) => i.due_date && day(i.due_date) < asOf && Number(i.outstanding) > 0)
    .map((i) => {
      const late = days(day(i.due_date), asOf);
      return {number: `${i.series || ''} ${i.number}`.trim(), issue_date: day(i.issue_date), due_date: day(i.due_date), gross: i.gross, outstanding: i.outstanding, daysLate: late,
        interest: (Math.round(Number(i.outstanding) * pct * late) / 100).toFixed(2)};
    }).sort((a, b) => (a.due_date < b.due_date ? -1 : 1));
  const debt = money.sum(lines.map((l) => l.outstanding)), interest = money.sum(lines.map((l) => l.interest));
  const company = (await db.query('SELECT name, company_code, address, email, phone, manager FROM company_settings WHERE id=1')).rows[0];
  const iban = (await db.query(`SELECT iban, bank_name FROM bank_accounts WHERE active AND kind='bank' ORDER BY id LIMIT 1`)).rows[0];
  const out = {asOf, rate: String(pct), payBy: payBy || null, counterparty: {id: cp.id, name: cp.name, code: cp.company_code, address: cp.address, email: cp.email || ''}, lines, debt, interest, total: money.add(debt, interest),
    company: {name: company.name, code: company.company_code, address: company.address, email: company.email, phone: company.phone, manager: company.manager, iban: iban?.iban || '', bank: iban?.bank_name || ''}};
  out.subject = `Priminimas dėl skolos – ${company.name}`;
  out.text = lines.length ? [
    'Laba diena,', '',
    `primename, kad ${asOf} dienai ${cp.name} yra neapmokėjusi ${lines.length === 1 ? 'šios sąskaitos' : 'šių sąskaitų'}, ${lines.length === 1 ? 'kurios' : 'kurių'} apmokėjimo terminas jau suėjęs:`, '',
    ...lines.map((l) => `• ${l.number} (${l.issue_date}), terminas ${l.due_date}, liko apmokėti ${fmtAmount(l.outstanding, true)} EUR, vėluojama ${l.daysLate} d.${pct ? `, delspinigiai ${fmtAmount(l.interest, true)} EUR` : ''}`), '',
    `Skola: ${fmtAmount(debt, true)} EUR.${pct ? ` Delspinigiai (${String(pct).replace('.', ',')} % už dieną): ${fmtAmount(interest, true)} EUR. Iš viso: ${fmtAmount(out.total, true)} EUR.` : ''}`,
    `Prašome skolą apmokėti${payBy ? ` iki ${payBy}` : ' artimiausiu metu'}${iban ? ` į sąskaitą ${iban.iban}` : ''}. Jei jau apmokėjote – atsiprašome ir prašome į šį laišką nekreipti dėmesio.`, '',
    'Pagarbiai', company.manager || '', company.name, [company.phone, company.email].filter(Boolean).join(', '),
  ].filter((x, i, a) => !(x === '' && a[i - 1] === '')).join('\n') : '';
  return out;
}

export function renderReminderPdf(rem) {
  const doc = new PDFDocument({size: 'A4', margins: {top: 45, bottom: 30, left: 55, right: 50}, info: {Title: `Priminimas dėl skolos ${rem.counterparty.name}`, Producer: 'Apskaita'}});
  doc.registerFont('r', path.join(ROOT, 'assets/fonts/DejaVuSans.ttf')); doc.registerFont('b', path.join(ROOT, 'assets/fonts/DejaVuSans-Bold.ttf'));
  const chunks = []; doc.on('data', (c) => chunks.push(c)); const done = new Promise((r) => doc.on('end', () => r(Buffer.concat(chunks))));
  const L = 55, W = 595 - 105, c = rem.company;
  doc.font('b').fontSize(10).text(c.name, L, 45); doc.font('r').fontSize(8.5).text([c.code ? `Įmonės kodas ${c.code}` : '', c.address, [c.phone, c.email].filter(Boolean).join(', ')].filter(Boolean).join('\n'));
  let y = doc.y + 18;
  doc.font('b').fontSize(10).text(rem.counterparty.name, L, y); doc.font('r').fontSize(8.5).text([rem.counterparty.code ? `Įmonės kodas ${rem.counterparty.code}` : '', rem.counterparty.address].filter(Boolean).join('\n') || ' ');
  y = doc.y + 22;
  doc.font('b').fontSize(13).text('PRIMINIMAS DĖL SKOLOS', L, y, {width: W, align: 'center'});
  doc.font('r').fontSize(9.5).text(rem.asOf, L, doc.y + 4, {width: W, align: 'center'});
  y = doc.y + 16;
  doc.fontSize(10).text(`Primename, kad ${rem.asOf} dienai mūsų apskaitos duomenimis yra neapmokėtos šios sąskaitos, kurių apmokėjimo terminas suėjęs:`, L, y, {width: W});
  y = doc.y + 10;
  const cols = [['Sąskaita', 105], ['Data', 62], ['Terminas', 62], ['Suma', 70], ['Liko apmokėti', 78], ['Vėluoja, d.', 50], ['Delspinigiai', 63]].filter((x) => Number(rem.rate) || x[0] !== 'Delspinigiai');
  const right = (i) => i >= 3;
  const rowOf = (vals, bold) => { let x = L; cols.forEach(([, w], i) => { doc.font(bold ? 'b' : 'r').fontSize(8.5).text(String(vals[i] ?? ''), x, y, {width: w - 5, align: right(i) ? 'right' : 'left'}); x += w; }); y += 14; };
  rowOf(cols.map((x) => x[0]), true); doc.moveTo(L, y - 3).lineTo(L + cols.reduce((s, x) => s + x[1], 0), y - 3).stroke();
  for (const l of rem.lines) { if (y > 740) { doc.addPage(); y = 45; } rowOf([l.number, l.issue_date, l.due_date, fmtAmount(l.gross, true), fmtAmount(l.outstanding, true), l.daysLate, fmtAmount(l.interest, true)]); }
  doc.moveTo(L, y - 2).lineTo(L + cols.reduce((s, x) => s + x[1], 0), y - 2).stroke(); y += 2;
  rowOf(['Iš viso', '', '', '', fmtAmount(rem.debt, true), '', fmtAmount(rem.interest, true)], true);
  y += 10;
  doc.font('r').fontSize(10).text(Number(rem.rate)
    ? `Skola ${fmtAmount(rem.debt, true)} EUR, delspinigiai (${String(rem.rate).replace('.', ',')} % už kiekvieną pavėluotą dieną) ${fmtAmount(rem.interest, true)} EUR, iš viso ${fmtAmount(rem.total, true)} EUR.`
    : `Skola iš viso ${fmtAmount(rem.debt, true)} EUR.`, L, y, {width: W});
  doc.text(`Prašome skolą apmokėti${rem.payBy ? ` iki ${rem.payBy}` : ' artimiausiu metu'}${c.iban ? ` į sąskaitą ${c.iban}${c.bank ? ` (${c.bank})` : ''}` : ''}. Jei skola jau apmokėta, prašome į šį priminimą nekreipti dėmesio.`, L, doc.y + 8, {width: W});
  y = doc.y + 40;
  doc.text(c.manager ? `Vadovas ${c.manager}` : 'Vadovas', L, y); doc.moveTo(L + 260, y + 11).lineTo(L + 420, y + 11).stroke(); doc.fontSize(7).text('(parašas)', L + 260, y + 13, {width: 160, align: 'center'});
  doc.end();
  return done;
}

/** Customers with overdue invoices on a date, the longest overdue first. */
export async function debtors(db, {asOf}) {
  const by = new Map();
  for (const i of await invoiceBalances(db, {register: 'sales', asOf, openOnly: true, limit: 100000})) {
    if (!i.due_date || day(i.due_date) >= asOf || Number(i.outstanding) <= 0) continue;
    const d = by.get(i.counterparty_id) || {id: i.counterparty_id, name: i.counterparty_name, invoices: 0, debt: '0.00', maxDays: 0};
    d.invoices++; d.debt = money.add(d.debt, i.outstanding); d.maxDays = Math.max(d.maxDays, days(day(i.due_date), asOf));
    by.set(i.counterparty_id, d);
  }
  return {asOf, items: [...by.values()].sort((a, b) => b.maxDays - a.maxDays)};
}
