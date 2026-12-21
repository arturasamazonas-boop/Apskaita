// Banko išrašo skaitymas paskolos pinigų judėjimui. Reads a bank statement (ISO 20022 camt.053 XML, a CSV/XLSX
// table, MT940, or the text of a PDF statement) and picks the movements that belong to one loan: money received or
// paid out, repayments and interest payments. No dependencies: the same file runs on the server (tests) and in the
// public calculator's page, where nothing is sent anywhere.
import {parseAmount} from './contract-parser.mjs';

const fold = (s) => String(s ?? '').toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/\s+/g, ' ').trim();
const pad = (n) => String(n).padStart(2, '0');
const validDate = (y, m, d) => { const t = new Date(Date.UTC(y, m - 1, d)); return t.getUTCFullYear() === y && t.getUTCMonth() === m - 1 && t.getUTCDate() === d ? `${y}-${pad(m)}-${pad(d)}` : null; };
/** "2025-01-31", "2025.01.31", "31.01.2025", "31/01/2025", "20250131" → ISO date or null. */
export function parseDay(raw) {
  const s = String(raw ?? '').trim();
  let m = /^(\d{4})[-./](\d{1,2})[-./](\d{1,2})/.exec(s);
  if (m) return validDate(+m[1], +m[2], +m[3]);
  m = /^(\d{1,2})[./-](\d{1,2})[./-](\d{4})/.exec(s);
  if (m) return validDate(+m[3], +m[2], +m[1]);
  m = /^(\d{4})(\d{2})(\d{2})$/.exec(s);
  return m ? validDate(+m[1], +m[2], +m[3]) : null;
}
/** A signed amount: "-1 234,56", "1.234,56-", "(1 234,56)" → {value: "1234.56", negative}. */
function signed(raw) {
  let s = String(raw ?? '').replace(/[\s\u00a0\u202f]/g, '').replace(/[A-Za-z€$£]+$/, '').replace(/^[A-Za-z€$£]+/, '');
  if (!s) return null;
  let negative = false;
  if (/^\(.*\)$/.test(s)) { negative = true; s = s.slice(1, -1); }
  if (/^[-−–]/.test(s)) { negative = true; s = s.slice(1); } else if (/[-−–]$/.test(s)) { negative = true; s = s.slice(0, -1); } else if (/^\+/.test(s)) s = s.slice(1);
  const value = parseAmount(/^\d+[.,]\d$/.test(s) ? `${s}0` : s);
  return value ? {value, negative} : null;
}
const row = (date, amount, incoming, name, purpose, currency) => ({date, amount, incoming, name: String(name || '').replace(/\s+/g, ' ').trim(), purpose: String(purpose || '').replace(/\s+/g, ' ').trim(), currency: (currency || 'EUR').toUpperCase()});

// ------------------------------------------------------------------ camt.053
const unxml = (s) => String(s ?? '').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&#(\d+);/g, (m, n) => String.fromCodePoint(+n)).replace(/&#x([0-9a-f]+);/gi, (m, n) => String.fromCodePoint(parseInt(n, 16))).replace(/&amp;/g, '&');
const tag = (xml, name) => { const m = new RegExp(`<(?:\\w+:)?${name}(?:\\s[^>]*)?>([\\s\\S]*?)</(?:\\w+:)?${name}>`).exec(xml); return m ? m[1] : ''; };
const tags = (xml, name) => [...xml.matchAll(new RegExp(`<(?:\\w+:)?${name}(?:\\s[^>]*)?>([\\s\\S]*?)</(?:\\w+:)?${name}>`, 'g'))].map((m) => m[1]);
const text = (xml, name) => unxml(tag(xml, name).replace(/<[^>]+>/g, ' ')).replace(/\s+/g, ' ').trim();

function fromCamt(xml) {
  const rows = [], issues = [];
  const stmts = tags(xml, 'Stmt').concat(tags(xml, 'Rpt'));
  for (const s of stmts) {
    const acct = tag(s, 'Acct'), currency = text(acct, 'Ccy') || 'EUR';
    for (const n of tags(s, 'Ntry')) {
      const status = text(n, 'Sts');
      if (status && !/BOOK/.test(status)) continue;
      const ccy = (/<(?:\w+:)?Amt\s[^>]*Ccy="([A-Z]{3})"/.exec(n) || [])[1] || currency;
      const date = parseDay(text(tag(n, 'BookgDt'), 'Dt') || text(tag(n, 'BookgDt'), 'DtTm') || text(tag(n, 'ValDt'), 'Dt'));
      const details = tags(n, 'TxDtls');
      // A batch entry carries several payments: each is taken on its own, with its own amount.
      for (const d of details.length ? details : [n]) {
        const incoming = (text(d, 'CdtDbtInd') || text(n.replace(/<(?:\w+:)?NtryDtls[\s\S]*$/, ''), 'CdtDbtInd') || text(n, 'CdtDbtInd')) !== 'DBIT';
        const amount = signed(details.length > 1 ? (text(tag(d, 'AmtDtls'), 'Amt') || text(d, 'Amt')) : text(n.replace(/<(?:\w+:)?NtryDtls[\s\S]*$/, ''), 'Amt') || text(n, 'Amt'));
        const parties = tag(d, 'RltdPties'), party = tag(parties, incoming ? 'Dbtr' : 'Cdtr');
        const name = text(party, 'Nm') || text(tag(parties, incoming ? 'UltmtDbtr' : 'UltmtCdtr'), 'Nm');
        const purpose = [...tags(tag(d, 'RmtInf'), 'Ustrd').map((x) => unxml(x)), text(tag(tag(d, 'RmtInf'), 'Strd'), 'Ref'), details.length ? '' : text(n, 'AddtlNtryInf')].filter(Boolean).join(' ') || text(n, 'AddtlNtryInf');
        if (!date || !amount) { issues.push('Viena išrašo eilutė neperskaityta (nerasta data arba suma).'); continue; }
        rows.push(row(date, amount.value, incoming, name, purpose, ccy));
      }
    }
  }
  return {format: 'camt.053 (XML)', rows, issues, owner: text(tag(tag(stmts[0] || '', 'Acct'), 'Ownr'), 'Nm')};
}

// ------------------------------------------------------------------ MT940
function fromMt940(src) {
  const fields = [], rows = [];
  for (const line of src.replace(/\r/g, '').split('\n')) {
    const m = /^:(\d{2}[A-Z]?):(.*)$/.exec(line);
    if (m) fields.push({tag: m[1], value: m[2]}); else if (fields.length && line.trim() && !/^-\s*$/.test(line)) fields[fields.length - 1].value += '\n' + line;
  }
  const ccy = (/^[CD]\d{6}([A-Z]{3})/.exec(fields.find((f) => /^60[FM]$/.test(f.tag))?.value || '') || [])[1] || 'EUR';
  fields.forEach((f, i) => {
    if (f.tag !== '61') return;
    const m = /^(\d{6})(\d{4})?(R?[CD])[A-Z]?([\d,]+)/.exec(f.value);
    if (!m) return;
    const info = fields[i + 1]?.tag === '86' ? fields[i + 1].value.replace(/\n/g, ' ') : '';
    const iban = (/\b([A-Z]{2}\d{2}[A-Z0-9]{12,30})\b/.exec(info) || [])[1] || '';
    const date = validDate(2000 + +m[1].slice(0, 2), +m[1].slice(2, 4), +m[1].slice(4, 6)), amount = signed(m[4]);
    if (date && amount) rows.push(row(date, amount.value, !(m[3] === 'D' || m[3] === 'RC'), iban ? info.slice(0, info.indexOf(iban)) : '', iban ? info.slice(info.indexOf(iban) + iban.length) : info, ccy));
  });
  return {format: 'MT940', rows, issues: [], owner: ''};
}

// ------------------------------------------------------------------ tables (CSV, XLSX)
const HINTS = {
  date: ['data', 'operacijos data', 'booking date', 'date', 'buhalterine data', 'iraso data', 'transaction date', 'completed date', 'date completed (utc)', 'mokejimo data', 'date started (utc)'],
  amount: ['suma', 'amount', 'suma eur', 'operacijos suma', 'suma saskaitos valiuta', 'payment amount', 'total amount'],
  debit: ['debetas', 'debit', 'islaidos', 'nurasyta', 'paid out'],
  credit: ['kreditas', 'credit', 'pajamos', 'iskaityta', 'paid in'],
  direction: ['d/k', 'd/c', 'kryptis', 'debit/credit', 'cdtdbtind', 'debetas/kreditas', 'c/d'],
  name: ['gavejas/moketojas', 'moketojas / gavejas', 'moketojas/gavejas', 'gavejas / moketojas', 'gavejas', 'moketojas', 'counterparty', 'partneris', 'beneficiary', 'payer', 'kontrahentas', 'payee', 'description', 'saskaitos savininkas'],
  purpose: ['paskirtis', 'mokejimo paskirtis', 'details', 'reference', 'aprasymas', 'informacija', 'payment purpose', 'paaiskinimai', 'purpose'],
  currency: ['valiuta', 'currency', 'payment currency'],
};
function mapping(headers) {
  const h = headers.map(fold), map = {};
  for (const [key, hints] of Object.entries(HINTS)) {
    let i = h.findIndex((x, n) => hints.includes(x) && !Object.values(map).includes(n));
    if (i < 0) i = h.findIndex((x, n) => x && hints.some((hint) => x.startsWith(hint)) && !Object.values(map).includes(n));
    if (i >= 0) map[key] = i;
  }
  return map;
}
function splitLine(line, delim) {
  const out = [];
  let cur = '', q = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (q) { if (ch === '"' && line[i + 1] === '"') { cur += '"'; i++; } else if (ch === '"') q = false; else cur += ch; }
    else if (ch === '"') q = true;
    else if (ch === delim) { out.push(cur); cur = ''; }
    else cur += ch;
  }
  out.push(cur);
  return out.map((x) => x.trim());
}
/** Rows of cells from delimited text. */
export function csvTable(src) {
  const lines = String(src).replace(/^\ufeff/, '').split(/\r?\n/).filter((l) => l.trim());
  const probe = lines.slice(0, 12);
  const delim = [';', '\t', ','].map((d) => [d, Math.max(...probe.map((l) => splitLine(l, d).length))]).sort((a, b) => b[1] - a[1])[0][0];
  return lines.map((l) => splitLine(l, delim));
}
/** A statement from a table of cells (the first row that names a date and an amount is the header). */
export function fromTable(table, format = 'CSV') {
  let head = -1, map = {};
  for (let i = 0; i < Math.min(table.length, 25) && head < 0; i++) {
    const m = mapping(table[i].map((c) => String(c ?? '')));
    if (m.date !== undefined && (m.amount !== undefined || m.debit !== undefined || m.credit !== undefined)) { head = i; map = m; }
  }
  if (head < 0) return {format, rows: [], issues: ['Lentelėje nerasta stulpelių „Data“ ir „Suma“ – tai gali būti ne banko išrašas.'], owner: ''};
  const rows = [];
  let skipped = 0;
  for (const r of table.slice(head + 1)) {
    const get = (k) => (map[k] !== undefined ? String(r[map[k]] ?? '').trim() : '');
    const date = parseDay(get('date'));
    let amount = null, incoming = true;
    if (map.amount !== undefined) {
      const a = signed(get('amount'));
      if (a) { amount = a.value; incoming = !a.negative; const dir = fold(get('direction')); if (dir) incoming = !/^(d|db|dbit|debit|debetas|-)/.test(dir); }
    }
    if (amount === null || Number(amount) === 0) {
      const d = signed(get('debit')), c = signed(get('credit'));
      if (d && Number(d.value)) { amount = d.value; incoming = false; } else if (c && Number(c.value)) { amount = c.value; incoming = true; }
    }
    if (!date || amount === null || Number(amount) === 0) { if (r.some((c) => String(c ?? '').trim()) && date) skipped++; continue; }
    rows.push(row(date, amount, incoming, get('name'), get('purpose') || (map.purpose === undefined ? '' : ''), get('currency')));
  }
  return {format, rows, issues: skipped ? [`${skipped} eilutės be sumos praleistos.`] : [], owner: ''};
}

// ------------------------------------------------------------------ PDF text
/** Lines of a PDF statement: a line that starts with a date and holds an amount; the lines under it belong to it. */
function fromText(src) {
  const lines = String(src).split(/\r?\n/).map((l) => l.replace(/\s+/g, ' ').trim()).filter(Boolean);
  const AMOUNT = /(?:^|\s)([+\-−–]?\s?\d{1,3}(?:[ \u00a0.,]\d{3})*[.,]\d{2}|[+\-−–]?\s?\d+[.,]\d{2})(?=\s|$)/g;
  const rows = [];
  let cur = null;
  for (const line of lines) {
    const d = /^(\d{4}[-.]\d{2}[-.]\d{2}|\d{2}[.]\d{2}[.]\d{4})\b/.exec(line);
    const amounts = d ? [...line.slice(d[0].length).matchAll(AMOUNT)].map((m) => ({raw: m[1], index: m.index + d[0].length})) : [];
    if (d && amounts.length) {
      // With a balance column the amount is the one before last; a second date at the start is the value date.
      const pick = amounts.length >= 2 && !/[+\-−–]/.test(amounts[amounts.length - 1].raw) && /[+\-−–]/.test(amounts[amounts.length - 2].raw) ? amounts[amounts.length - 2] : amounts[0];
      const a = signed(pick.raw);
      if (!a || !parseDay(d[0])) { cur = null; continue; }
      const words = line.slice(d[0].length, pick.index).replace(/^\s*\d{4}[-.]\d{2}[-.]\d{2}\s*/, '').trim();
      const explicit = /[+\-−–]/.test(pick.raw);
      cur = {date: parseDay(d[0]), amount: a.value, incoming: explicit ? !a.negative : null, words: [words], rest: line.slice(pick.index + pick.raw.length)};
      rows.push(cur);
    } else if (cur && !/^(?:puslapis|page|likutis|balance|iš viso|total|apyvarta)\b/i.test(line) && cur.words.length < 6) cur.words.push(line);
    else cur = null;
  }
  const out = [], issues = [];
  let unsure = 0;
  for (const r of rows) {
    const all = r.words.join(' ');
    let incoming = r.incoming;
    if (incoming === null) { incoming = /\b(?:K|CR|kreditas|įplaukos|gauta)\b/i.test(r.rest) ? true : /\b(?:D|DR|debetas|išlaidos)\b/i.test(r.rest) ? false : null; }
    if (incoming === null) { unsure++; incoming = true; }
    out.push({...row(r.date, r.amount, incoming, r.words[0], r.words.slice(1).join(' ') || all, 'EUR'), unsure: r.incoming === null});
  }
  if (out.length) issues.push('Išrašas perskaitytas iš PDF teksto – patikrinkite kiekvieną eilutę. Tiksliau skaitomas banko eksportas XML (camt.053) arba CSV formatu.');
  if (unsure) issues.push(`${unsure} eilutėse neaišku, ar pinigai gauti, ar išmokėti – patikrinkite rūšį.`);
  return {format: 'PDF tekstas', rows: out, issues, owner: ''};
}

/** A statement from the text of a file: {format, rows: [{date, amount, incoming, name, purpose, currency}], issues, owner}. */
export function readStatementText(src) {
  const s = String(src || '');
  if (/<(?:\w+:)?(?:BkToCstmrStmt|BkToCstmrAcctRpt)\b/.test(s)) return fromCamt(s);
  if (/^:20:/m.test(s) && /^:61:/m.test(s)) return fromMt940(s);
  const table = csvTable(s);
  if (table.length > 1 && Math.max(...table.slice(0, 12).map((r) => r.length)) >= 3) { const t = fromTable(table, 'CSV'); if (t.rows.length) return t; }
  const t = fromText(s);
  if (!t.rows.length) t.issues.push('Faile nerasta banko operacijų. Tinka banko išrašas XML (camt.053), CSV, XLSX arba PDF su tekstu.');
  return t;
}

// ------------------------------------------------------------------ which movements belong to the loan
const LEGAL = /\b(?:uab|ab|mb|ii|vsi|zub|kb|sia|ou|as|ltd|llc|gmbh|oy)\b/g;
const nameKey = (s) => fold(s).replace(/[„“”"'`.,()]/g, ' ').replace(LEGAL, ' ').replace(/\s+/g, ' ').trim();
const LOAN_WORDS = /paskol|loan|kredit|\bsutart|\bagreement/;
const INTEREST_WORDS = /palukan|interest|\bproc\b|procent/;
const REPAY_WORDS = /grazin|repay|return|dengim/;

/**
 * Picks the statement rows of one loan. terms: {lender, borrower, principal, contractNo, side?} (side – whose
 * statement it is, when the person has said so).
 * Returns {side: 'borrower'|'lender'|null, moves: [{date, amount, kind, selected, name, purpose, incoming, why}], other}.
 * side – whose statement it is. A row is selected when it is clearly the loan's; rows of the same party without a
 * word about the loan are listed unselected, for the person to decide.
 */
export function pickLoanMoves(rows, terms = {}) {
  const lender = nameKey(terms.lender), borrower = nameKey(terms.borrower);
  const no = fold(terms.contractNo).replace(/\s+/g, '');
  const principal = terms.principal ? Number(terms.principal) : null;
  const has = (hay, key) => key.length >= 3 && hay.includes(key);
  const seen = rows.map((r) => {
    const name = nameKey(r.name), words = fold(`${r.purpose} ${r.name}`);
    const party = has(name, lender) ? 'lender' : has(name, borrower) ? 'borrower' : has(words, lender) ? 'lender' : has(words, borrower) ? 'borrower' : null;
    const byNo = no.length >= 3 && words.replace(/\s+/g, '').includes(no) && LOAN_WORDS.test(words);
    const about = LOAN_WORDS.test(fold(r.purpose)) || INTEREST_WORDS.test(fold(r.purpose));
    return {r, party, byNo, about, exact: principal !== null && Number(r.amount) === principal};
  });
  // Whose statement: the counterparty named in its rows is the other side of the loan.
  const votes = {lender: seen.filter((x) => x.party === 'lender' && (x.about || x.exact)).length, borrower: seen.filter((x) => x.party === 'borrower' && (x.about || x.exact)).length};
  let side = terms.side === 'lender' || terms.side === 'borrower' ? terms.side : votes.lender > votes.borrower ? 'borrower' : votes.borrower > votes.lender ? 'lender' : null;
  if (!side) { const any = {lender: seen.filter((x) => x.party === 'lender').length, borrower: seen.filter((x) => x.party === 'borrower').length}; side = any.lender > any.borrower ? 'borrower' : any.borrower > any.lender ? 'lender' : null; }
  const named = !!(lender || borrower);
  let cand = seen.filter((x) => (side ? x.party === (side === 'borrower' ? 'lender' : 'borrower') : false) || x.byNo || (!named && x.about) || (!side && x.about));
  // Without names to go by, the first movement of the loan's own amount tells the direction.
  if (!side) {
    const first = cand.filter((x) => x.about || x.byNo).sort((a, b) => (a.r.date < b.r.date ? -1 : 1));
    const lead = first.find((x) => x.exact) || first.find((x) => !INTEREST_WORDS.test(fold(x.r.purpose)) && !REPAY_WORDS.test(fold(x.r.purpose)));
    if (lead) side = lead.r.incoming ? 'borrower' : 'lender';
  }
  const moves = cand.map((x) => {
    const p = fold(x.r.purpose), money = side === 'lender' ? !x.r.incoming : x.r.incoming; // true: the loan's money going to the borrower
    const interest = INTEREST_WORDS.test(p), both = interest && (REPAY_WORDS.test(p.replace(/palukan\w*\s+grazin\w*/g, '')) || /paskol\w*\s+ir\s+palukan|palukan\w*\s+ir\s+paskol/.test(p));
    const kind = money ? 'disbursement' : interest && !both ? 'interest_payment' : 'repayment';
    const selected = x.byNo || x.about || x.exact;
    const why = both ? 'Mokėjime ir paskola, ir palūkanos – išskaidykite sumą.' : !selected ? 'Paskirtyje paskola nepaminėta – pažymėkite, jei tai šios paskolos mokėjimas.' : x.r.unsure ? 'Neaišku, ar pinigai gauti, ar išmokėti – patikrinkite rūšį.' : '';
    return {date: x.r.date, amount: x.r.amount, currency: x.r.currency, kind, selected: selected && !(side === null), name: x.r.name, purpose: x.r.purpose, incoming: x.r.incoming, why};
  }).sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : 0));
  return {side, moves, other: rows.length - moves.length};
}
