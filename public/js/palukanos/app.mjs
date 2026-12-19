// The public interest calculator. Runs entirely in this page: the agreement is read, its terms are found, interest
// is calculated and the Excel file is built here, with the program's own modules. The page's policy
// (connect-src 'none') makes the browser refuse any attempt to send data, and the page checks that at start.
import {calcInterest, BASES} from '/palukanos/lib/loans/interest.mjs';
import {parseLoanContract} from '/palukanos/lib/loans/contract-parser.mjs';
import {interestReportWorkbook} from '/palukanos/lib/loans/interest-report.xlsx.mjs';
import {readAgreement, warmUp} from '/palukanos/read.mjs';
import {dateField} from '/palukanos/date-field.mjs';

const root = document.getElementById('app');
function h(tag, attrs, ...kids) {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs || {})) {
    if (v === null || v === undefined || v === false) continue;
    if (k === 'class') el.className = v;
    else if (k.startsWith('on')) el.addEventListener(k.slice(2), v);
    else if (k === 'value') el.value = v;
    else if (k === 'checked') el.checked = !!v;
    else el.setAttribute(k, v === true ? '' : v);
  }
  // Dates are always shown year-month-day, not in the browser's own order.
  if (tag === 'input' && el.type === 'date') dateField(el);
  for (const kid of kids.flat(3)) if (kid !== null && kid !== undefined && kid !== false) el.append(kid);
  return el;
}
const clear = (el, ...kids) => { el.replaceChildren(...kids.flat(3).filter((k) => k !== null && k !== undefined && k !== false)); return el; };
const today = () => new Intl.DateTimeFormat('sv-SE').format(new Date());
const money = (v) => new Intl.NumberFormat('lt-LT', {minimumFractionDigits: 2, maximumFractionDigits: 2}).format(Number(v));
const pct = (v) => `${String(Number(v)).replace('.', ',')} %`;
/** A real calendar date written year-month-day. */
const ISO = {test: (v) => /^\d{4}-\d{2}-\d{2}$/.test(v || '') && !Number.isNaN(Date.parse(v)) && new Date(v).toISOString().slice(0, 10) === v};
/** "10 000,50" → "10000.50"; '' when it is not a number. */
const num = (v) => { const t = String(v ?? '').replace(/[\s  ]/g, '').replace(',', '.'); return /^\d+(\.\d+)?$/.test(t) ? t : ''; };

/** A passage cut out of the agreement by position: shown from a whole word to a whole word. */
const passage = (q) => { const t = String(q).replace(/\s+/g, ' ').trim(); return t.length < 60 ? `„${t}“` : `„…${t.replace(/^\S*\s/, '').replace(/\s\S*$/, '')}…“`; };
const KINDS = {disbursement: 'Pinigų gavimas (išmokėjimas)', repayment: 'Paskolos grąžinimas', rate_change: 'Palūkanų normos pakeitimas', interest_payment: 'Palūkanų mokėjimas'};
let seq = 0;
const newEvent = (kind = 'disbursement', v = {}) => ({id: ++seq, kind, date: v.date || '', amount: v.amount || '', rate: v.rate || ''});
let events = [newEvent()];
let evidence = {}, fromDoc = new Set(), docInfo = null, lastCalc = null;
// The first payout's date when it was copied from the agreement's date (kept in step with it until typed over).
let autoDate = '';
const star = () => h('span', {class: 'star', title: 'Reikšmė paimta iš sutarties', role: 'img', 'aria-label': 'paimta iš sutarties'}, '★');

// ---------------------------------------------------------------- form
const f = {
  lender: h('input', {type: 'text', id: 'f-lender', autocomplete: 'off', placeholder: 'pvz. UAB „Skolintojas“'}),
  borrower: h('input', {type: 'text', id: 'f-borrower', autocomplete: 'off', placeholder: 'pvz. UAB „Gavėjas“'}),
  contractNo: h('input', {type: 'text', id: 'f-no', autocomplete: 'off'}),
  contractDate: h('input', {type: 'date', id: 'f-cdate'}),
  currency: h('select', {id: 'f-ccy'}, ['EUR', 'USD', 'GBP', 'PLN', 'CHF', 'SEK', 'NOK'].map((c) => h('option', {value: c}, c))),
  rate: h('input', {type: 'text', id: 'f-rate', inputmode: 'decimal', autocomplete: 'off', placeholder: 'pvz. 6,5'}),
  basis: h('select', {id: 'f-basis'}, Object.entries(BASES).map(([k, v]) => h('option', {value: k}, v))),
  lastDay: h('input', {type: 'checkbox', id: 'f-lastday', checked: true}),
  asOf: h('input', {type: 'date', id: 'f-asof', value: today()}),
  maturity: h('input', {type: 'date', id: 'f-maturity'}),
};
f.basis.value = 'actact';
const stars = {};   // field → the ★ beside its label, shown while the value is the one read from the agreement
const field = (key, label, control, help) => {
  stars[key] = star(); stars[key].hidden = true;
  return h('div', {class: 'field', 'data-field': key}, h('div', {class: 'label-row'}, h('label', {for: control.id}, label), stars[key]), control, help ? h('p', {class: 'help'}, help) : null);
};
function showMarks() {
  for (const [key, el] of Object.entries(stars)) { el.hidden = !fromDoc.has(key); el.closest('.field').classList.toggle('from-doc', fromDoc.has(key)); }
}
for (const [key, el] of Object.entries(f)) el.addEventListener('input', () => {
  fromDoc.delete(key);
  // The payout date follows the agreement's date until the person sets it.
  if (key === 'contractDate' && (!events[0].date || events[0].date === autoDate) && events[0].kind === 'disbursement') { events[0].date = autoDate = f.contractDate.value; fromDoc.delete('firstDate'); renderEvents(); }
  showMarks(); recalc();
});

// ---------------------------------------------------------------- money movements
const eventsBox = h('div', {class: 'events'});
function renderEvents() {
  clear(eventsBox, events.map((e, i) => {
    const kind = h('select', {'aria-label': 'Rūšis'}, Object.entries(KINDS).map(([k, v]) => h('option', {value: k}, v)));
    kind.value = e.kind;
    const date = h('input', {type: 'date', 'aria-label': 'Data', value: e.date});
    const isRate = e.kind === 'rate_change';
    const amount = h('input', {type: 'text', inputmode: 'decimal', autocomplete: 'off', 'aria-label': isRate ? 'Nauja norma, %' : 'Suma', placeholder: isRate ? 'nauja norma, %' : 'suma', value: isRate ? e.rate : e.amount});
    kind.addEventListener('change', () => { e.kind = kind.value; renderEvents(); recalc(); });
    date.addEventListener('input', () => { e.date = date.value; if (i === 0) { fromDoc.delete('firstDate'); autoDate = ''; hint.hidden = true; } recalc(); });
    amount.addEventListener('input', () => { if (e.kind === 'rate_change') e.rate = amount.value; else e.amount = amount.value; if (i === 0) fromDoc.delete('principal'); recalc(); });
    const mark = (el, key) => (i === 0 && fromDoc.has(key) ? h('span', {class: 'marked'}, el, star()) : el);
    if (i === 0 && fromDoc.has('principal')) amount.classList.add('read');
    if (i === 0 && fromDoc.has('firstDate')) date.classList.add('read');
    const unmark = (el) => el.addEventListener('input', () => { el.classList.remove('read'); if (el.parentElement.classList.contains('marked')) el.parentElement.querySelector('.star')?.remove(); });
    unmark(amount); unmark(date);
    const hint = h('p', {class: 'help', hidden: !(i === 0 && autoDate && e.date === autoDate)}, 'Data paimta iš sutarties datos – pakeiskite, jei pinigai gauti kitą dieną.');
    return h('div', {class: 'event'},
      h('div', {class: 'event-row'}, kind, mark(date, 'firstDate'), mark(amount, 'principal'), h('span', {class: 'unit'}, isRate ? '%' : f.currency.value),
        events.length > 1 ? h('button', {type: 'button', class: 'icon-btn', title: 'Pašalinti eilutę', 'aria-label': 'Pašalinti eilutę', onclick: () => { events = events.filter((x) => x !== e); renderEvents(); recalc(); }}, '×') : h('span', {class: 'icon-gap'})),
      hint);
  }));
}
const addEvent = (kind) => { events.push(newEvent(kind)); renderEvents(); recalc(); eventsBox.lastElementChild?.querySelector('.date-input')?.focus(); };

// ---------------------------------------------------------------- the agreement
const dropNote = h('p', {class: 'drop-note'});
const fileInput = h('input', {type: 'file', id: 'file', accept: '.pdf,.docx,.txt,application/pdf,application/vnd.openxmlformats-officedocument.wordprocessingml.document', hidden: true});
const docBox = h('div', {class: 'doc-result', hidden: true});
const drop = h('div', {class: 'drop', role: 'button', tabindex: '0', 'aria-label': 'Įkelti paskolos sutartį'},
  h('strong', null, 'Įtempkite sutartį čia arba spustelėkite'),
  h('span', null, 'PDF su tekstu arba DOCX. Failas niekur nesiunčiamas.'), dropNote);
drop.addEventListener('click', () => fileInput.click());
drop.addEventListener('keydown', (e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); fileInput.click(); } });
for (const ev of ['dragenter', 'dragover']) drop.addEventListener(ev, (e) => { e.preventDefault(); drop.classList.add('over'); });
for (const ev of ['dragleave', 'drop']) drop.addEventListener(ev, (e) => { e.preventDefault(); drop.classList.remove('over'); });
drop.addEventListener('drop', (e) => { const file = e.dataTransfer?.files?.[0]; if (file) takeFile(file); });
fileInput.addEventListener('change', () => { const file = fileInput.files?.[0]; fileInput.value = ''; if (file) takeFile(file); });
// A file dropped beside the area must not make the browser navigate to it.
for (const ev of ['dragover', 'drop']) window.addEventListener(ev, (e) => e.preventDefault());

const FOUND = {lender: 'Paskolos davėjas', borrower: 'Paskolos gavėjas', contractNo: 'Sutarties numeris', contractDate: 'Sutarties data', principal: 'Paskolos suma', currency: 'Valiuta', rate: 'Metinė palūkanų norma', maturity: 'Grąžinimo terminas', firstDate: 'Pinigų išmokėjimo diena', basis: 'Dienų skaičiavimo bazė'};
async function takeFile(file) {
  dropNote.className = 'drop-note'; dropNote.textContent = `Skaitoma „${file.name}“…`;
  try {
    const doc = await readAgreement(file);
    const {fields: x, evidence: ev, warnings} = parseLoanContract(doc.text, {});
    evidence = {}; fromDoc = new Set();
    const set = (key, value, quote, apply) => { if (value === null || value === undefined || value === '') return; apply(value); fromDoc.add(key); if (quote) evidence[key] = quote; };
    set('principal', x.principal, ev.principal, (v) => { events[0].kind = 'disbursement'; events[0].amount = String(v).replace('.', ','); });
    set('currency', x.currency, ev.currency, (v) => { if (![...f.currency.options].some((o) => o.value === v)) f.currency.append(h('option', {value: v}, v)); f.currency.value = v; });
    set('rate', x.rate, ev.rate, (v) => { f.rate.value = String(v).replace('.', ','); });
    set('basis', x.basis, ev.basis, (v) => { f.basis.value = v; });
    set('contractDate', x.contractDate, ev.contractDate, (v) => { f.contractDate.value = v; });
    set('maturity', x.maturityDate, ev.maturityDate, (v) => { f.maturity.value = v; });
    // The payout day: the one the agreement names, otherwise the agreement's own date (the person corrects it if the money came later).
    autoDate = '';
    if (x.plannedDisbursement) set('firstDate', x.plannedDisbursement, ev.plannedDisbursement, (v) => { events[0].date = v; });
    // Copied from the agreement's date, it is a guess, not a value read from the agreement: no star, no highlight.
    else if (x.contractDate) { events[0].kind = 'disbursement'; events[0].date = autoDate = x.contractDate; }
    set('contractNo', x.contractNo, ev.contractNo, (v) => { f.contractNo.value = v; });
    set('lender', x.lender?.name, ev.lender, (v) => { f.lender.value = v; });
    set('borrower', x.borrower?.name, ev.borrower, (v) => { f.borrower.value = v; });
    const found = Object.keys(FOUND).filter((k) => fromDoc.has(k)), missing = ['principal', 'rate'].filter((k) => !fromDoc.has(k));
    // The program's hints about its own company and bank do not apply here. What may change the result stays in
    // sight; the rest is folded away.
    const notes = warnings.filter((w) => !/banko operacij|ar įmonė paskolą gavo/.test(w));
    const key = notes.filter((w) => /kintam|perskaičiuota|kita palūkanų norma/i.test(w)), other = notes.filter((w) => !key.includes(w));
    // One passage per value: the currency stands beside the amount, 
    const quoted = found.filter((k) => evidence[k] && k !== 'currency');
    docInfo = {name: file.name, kind: doc.kind, pages: doc.pages};
    clear(docBox,
      h('div', {class: 'doc-head'}, h('strong', null, file.name), h('span', {class: 'muted'}, ` · ${doc.kind}${doc.pages ? `, ${doc.pages} psl.` : ''}`),
        h('button', {type: 'button', class: 'link-btn', onclick: forgetFile}, 'Pamiršti failą')),
      found.length ? h('p', null, star(), ` – iš sutarties užpildyti laukai (${found.length}). Patikrinkite juos.`)
        : h('p', {class: 'warn'}, 'Sutarties sąlygų atpažinti nepavyko – suveskite jas ranka.'),
      missing.length && found.length ? h('p', {class: 'warn'}, `Nerasta: ${missing.map((k) => FOUND[k].toLowerCase()).join(', ')} – įrašykite.`) : null,
      key.length ? h('ul', {class: 'notes'}, key.map((w) => h('li', null, w))) : null,
      quoted.length ? h('details', {class: 'quotes'}, h('summary', null, `Sutarties vietos, iš kurių paimta (${quoted.length})`),
        h('dl', null, quoted.map((k) => [h('dt', null, FOUND[k]), h('dd', null, passage(evidence[k]))]))) : null,
      other.length ? h('details', null, h('summary', null, `Pastabos (${other.length})`), h('ul', null, other.map((w) => h('li', null, w)))) : null);
    docBox.hidden = false; dropNote.textContent = '';
    renderEvents(); showMarks(); recalc();
  } catch (e) {
    dropNote.className = 'drop-note error'; dropNote.textContent = e?.message || 'Failo perskaityti nepavyko.';
  }
}
function forgetFile() { docInfo = null; evidence = {}; fromDoc = new Set(); autoDate = ''; docBox.hidden = true; clear(docBox); dropNote.textContent = ''; renderEvents(); showMarks(); }

// ---------------------------------------------------------------- the calculation
const result = h('div', {class: 'result', 'aria-live': 'polite'});
function inputs() {
  const problems = [];
  const rate = num(f.rate.value);
  if (!rate) problems.push('Įrašykite metinę palūkanų normą.');
  else if (Number(rate) >= 1000) problems.push('Palūkanų norma per didelė.');
  if (!ISO.test(f.asOf.value)) problems.push('Nurodykite, iki kurios dienos skaičiuoti.');
  const list = [];
  events.forEach((e, i) => {
    const what = KINDS[e.kind].toLowerCase(), n = `${i + 1} eilutė (${what})`;
    if (!e.date && !e.amount && !e.rate && i > 0) return; // an empty row just added
    if (!ISO.test(e.date)) { problems.push(`${n}: nurodykite datą.`); return; }
    if (e.kind === 'rate_change') { const r = num(e.rate); if (!r) { problems.push(`${n}: įrašykite naują normą.`); return; } list.push({date: e.date, kind: e.kind, rate: r}); return; }
    const a = num(e.amount);
    if (!a || Number(a) <= 0) { problems.push(`${n}: įrašykite sumą.`); return; }
    list.push({date: e.date, kind: e.kind, amount: Number(a).toFixed(2)});
  });
  if (!list.some((e) => e.kind === 'disbursement') && !problems.length) problems.push('Įrašykite bent vieną pinigų gavimą.');
  const first = list.filter((e) => e.kind === 'disbursement').map((e) => e.date).sort()[0];
  if (first && ISO.test(f.asOf.value) && f.asOf.value < first) problems.push('Data „Skaičiuoti iki“ ankstesnė už pinigų gavimo dieną.');
  return {problems, rate, events: list, first, asOf: f.asOf.value, basis: f.basis.value, includeLastDay: f.lastDay.checked};
}
function recalc() {
  const x = inputs();
  lastCalc = null;
  const untouched = !f.rate.value && events.every((e) => !e.date && !e.amount && !e.rate);
  if (x.problems.length) {
    clear(result, untouched ? h('p', {class: 'muted'}, 'Įkelkite sutartį arba įrašykite sumą, datą ir normą – rezultatas atsiras čia.')
      : h('ul', {class: 'problems'}, x.problems.map((p) => h('li', null, p))));
    return;
  }
  let c;
  try { c = calcInterest({events: x.events, rate: x.rate, basis: x.basis, asOf: x.asOf, includeLastDay: x.includeLastDay, includeEndDay: true}); }
  catch (e) { clear(result, h('ul', {class: 'problems'}, h('li', null, e.message))); return; }
  lastCalc = {x, c};
  const ccy = f.currency.value;
  const tile = (label, value, cls) => h('div', {class: ['tile', cls].filter(Boolean).join(' ')}, h('span', {class: 'tile-label'}, label), h('span', {class: 'tile-value'}, value));
  clear(result,
    h('div', {class: 'tiles'}, tile('Priskaičiuota palūkanų', `${money(c.interest)} ${ccy}`, 'main'), tile('Sumokėta palūkanų', `${money(c.paid)} ${ccy}`), tile('Liko mokėti palūkanų', `${money(c.due)} ${ccy}`),
      tile('Negrąžinta paskolos', `${money(c.balance)} ${ccy}`), tile('Dienų', String(c.days))),
    c.issues.length ? h('ul', {class: 'problems'}, c.issues.map((p) => h('li', null, p))) : null,
    h('div', {class: 'table-wrap'}, h('table', null,
      h('thead', null, h('tr', null, ['Nuo', 'Iki (imtinai)', 'Dienų', 'Paskolos likutis', 'Norma', 'Palūkanos'].map((t, i) => h('th', {class: i >= 2 ? 'num' : ''}, t)))),
      h('tbody', null, c.periods.map((p) => h('tr', {title: p.parts.map((q) => `${money(p.balance)} × ${pct(p.rate)} × ${q.days} d. / ${q.denom}`).join(' + ')},
        h('td', null, p.from), h('td', null, p.to), h('td', {class: 'num'}, String(p.days)), h('td', {class: 'num'}, money(p.balance)), h('td', {class: 'num'}, pct(p.rate)), h('td', {class: 'num'}, money(p.interest))))),
      h('tfoot', null, h('tr', null, h('td', {colspan: '2'}, 'Iš viso'), h('td', {class: 'num'}, String(c.days)), h('td'), h('td'), h('td', {class: 'num'}, money(c.interest)))))),
    h('details', null, h('summary', null, 'Kaip skaičiuojama'), h('p', {class: 'help'}, `Likutis × metinė norma × dienos / metų dienos (${BASES[x.basis]}). Nuo ${x.first} iki ${x.asOf} imtinai; grąžinimo diena ${x.includeLastDay ? 'įskaičiuojama' : 'neįskaičiuojama'}. Kiekvieno laikotarpio palūkanos laikomos 1/10 000 cento tikslumu, apvalinama tik bendra suma.`)),
    h('div', {class: 'actions'}, h('button', {type: 'button', class: 'btn primary', id: 'excel', onclick: downloadExcel}, 'Atsisiųsti Excel'), h('button', {type: 'button', class: 'btn', onclick: () => window.print()}, 'Spausdinti'),
      h('span', {class: 'help', id: 'excel-note'})));
}

async function downloadExcel() {
  if (!lastCalc) return;
  const {x} = lastCalc, note = document.getElementById('excel-note');
  try {
    if (!globalThis.ExcelJS) throw new Error('Excel rengyklė dar neįsikėlė – pabandykite po akimirkos.');
    const lender = f.lender.value.trim(), borrower = f.borrower.value.trim();
    const loan = {events: x.events.map((e) => ({event_date: e.date, kind: e.kind, amount: e.amount, rate: e.rate, note: ''})), annual_rate: x.rate, basis: x.basis, include_last_day: x.includeLastDay, direction: 'received',
      contract_no: f.contractNo.value.trim(), contract_date: f.contractDate.value || null,
      parties_text: [lender && `Paskolos davėjas: ${lender}`, borrower && `Paskolos gavėjas: ${borrower}`].filter(Boolean).join('. ') || `Paskola (${f.currency.value})`};
    const wb = interestReportWorkbook(globalThis.ExcelJS, loan, {name: borrower || lender || ''}, {from: x.first, to: x.asOf});
    const blob = new Blob([await wb.xlsx.writeBuffer()], {type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'});
    const url = URL.createObjectURL(blob);
    const no = f.contractNo.value.trim().replace(/[^\p{L}\p{N}._-]+/gu, '-').slice(0, 30);
    const a = h('a', {href: url, download: `${x.asOf} paskolos palukanos${no ? ` ${no}` : ''}.xlsx`});
    document.body.append(a); a.click(); a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 30000);
    note.textContent = 'Failas sukurtas ir išsaugotas jūsų kompiuteryje.';
  } catch (e) { note.textContent = e?.message || 'Excel failo sukurti nepavyko.'; note.classList.add('error'); }
}

function reset() {
  for (const k of ['lender', 'borrower', 'contractNo', 'contractDate', 'rate', 'maturity']) f[k].value = '';
  f.currency.value = 'EUR'; f.basis.value = 'actact'; f.lastDay.checked = true; f.asOf.value = today();
  for (const o of [...f.currency.options].slice(7)) o.remove();
  events = [newEvent()]; forgetFile(); renderEvents(); recalc();
}

// ---------------------------------------------------------------- "nothing leaves this page", checked
const proof = h('p', {class: 'proof'}, 'Tikrinama…');
async function checkIsolation() {
  // The page tries to reach its own server. Under its policy the browser must refuse – if it does not, the visitor is told.
  let leaked = false;
  try { await fetch(`/palukanos?patikra=${Date.now()}`, {method: 'HEAD', cache: 'no-store'}); leaked = true; } catch { /* refused, as it must be */ }
  if (leaked) { proof.className = 'proof bad'; proof.textContent = 'Dėmesio: šiame lange siuntimo apsauga neįsijungė. Sutarties nekelkite – pildykite ranka ir praneškite mums.'; }
  else { proof.className = 'proof ok'; clear(proof, h('strong', null, '✓ Patikrinta: '), 'naršyklė užblokavo šio puslapio bandymą ką nors išsiųsti.'); }
}

// ---------------------------------------------------------------- the page
clear(root,
  h('header', {class: 'top'}, h('div', {class: 'wrap'}, h('h1', null, 'Paskolos palūkanų skaičiuoklė'),
    h('p', {class: 'lead'}, 'Įkelkite sutartį arba suveskite sąlygas – gausite palūkanas ir Excel su formulėmis.'))),
  h('main', {class: 'wrap'},
    h('section', {class: 'privacy', 'aria-label': 'Privatumas'},
      h('h2', null, 'Jūsų sutartis nepalieka šio kompiuterio'),
      proof,
      h('details', null, h('summary', null, 'Plačiau'),
        h('p', null, 'Sutartis perskaitoma, palūkanos suskaičiuojamos ir Excel failas sukuriamas ', h('strong', null, 'jūsų naršyklėje'), '. Į mūsų ar kieno nors kito serverį nesiunčiama nieko: nei failas, nei jo tekstas, nei įvesti skaičiai. Dirbtinis intelektas sutarties neskaito.'),
        h('p', null, h('strong', null, 'Kaip tuo įsitikinti pačiam:')),
        h('ul', null,
          h('li', null, 'Atsidarius puslapiui išjunkite internetą (arba įjunkite lėktuvo režimą) – skaičiuoklė veiks toliau, sutartį perskaitys ir Excel sukurs.'),
          h('li', null, 'Naršyklės kūrėjo įrankiuose (F12 → „Network“) įkėlus sutartį neatsiras nė vienos užklausos.'),
          h('li', null, 'Puslapis pateikiamas su taisykle „connect-src \'none\'“ – ja naršyklė pati uždraudžia šiam puslapiui bet kokį ryšį. Uždarius kortelę nieko nelieka: duomenys niekur neišsaugomi.')))),
    h('section', {class: 'card'}, h('h2', null, h('span', {class: 'step'}, '1'), 'Sutartis ', h('span', {class: 'optional'}, 'nebūtina')), drop, fileInput, docBox),
    h('section', {class: 'card'}, h('h2', null, h('span', {class: 'step'}, '2'), 'Paskolos sąlygos'),
      h('div', {class: 'grid'},
        field('lender', 'Paskolos davėjas', f.lender), field('borrower', 'Paskolos gavėjas', f.borrower), field('contractNo', 'Sutarties Nr.', f.contractNo), field('contractDate', 'Sutarties data', f.contractDate),
        field('rate', 'Metinė palūkanų norma, %', f.rate),
        field('currency', 'Valiuta', f.currency),
        field('asOf', 'Skaičiuoti iki (imtinai)', f.asOf),
        field('maturity', 'Grąžinimo terminas', f.maturity, h('button', {type: 'button', class: 'link-btn', onclick: () => { if (f.maturity.value) { f.asOf.value = f.maturity.value; recalc(); } }}, 'Skaičiuoti iki termino'))),
      h('details', {class: 'more'}, h('summary', null, 'Papildomi nustatymai'),
        h('div', {class: 'grid'}, field('basis', 'Dienų skaičiavimo bazė', f.basis, 'Jei sutartyje nenurodyta, dažniausiai taikomos faktinės dienos.')),
        h('label', {class: 'check', title: 'Už dieną, kurią paskola grąžinama, palūkanos dar skaičiuojamos'}, f.lastDay, h('span', null, 'Įskaičiuoti grąžinimo dieną')))),
    h('section', {class: 'card'}, h('h2', null, h('span', {class: 'step'}, '3'), 'Pinigų judėjimas'),
      eventsBox,
      h('div', {class: 'actions'}, h('button', {type: 'button', class: 'btn', onclick: () => addEvent('disbursement')}, '+ Gavimas'), h('button', {type: 'button', class: 'btn', onclick: () => addEvent('repayment')}, '+ Grąžinimas'),
        h('button', {type: 'button', class: 'btn', onclick: () => addEvent('rate_change')}, '+ Normos pakeitimas'), h('button', {type: 'button', class: 'btn', onclick: () => addEvent('interest_payment')}, '+ Palūkanų mokėjimas'))),
    h('section', {class: 'card'}, h('h2', null, h('span', {class: 'step'}, '4'), 'Rezultatas'), result),
    h('p', {class: 'foot-actions'}, h('button', {type: 'button', class: 'link-btn', onclick: reset}, 'Išvalyti viską'))),
  h('footer', {class: 'wrap foot'},
    h('p', null, 'Rezultatas – aritmetika pagal jūsų įvestas sąlygas, ne teisinė ar mokestinė konsultacija. Automatinis sutarties skaitymas gali suklysti – patikrinkite.'),
    h('p', null, 'Įrankis iš apskaitos programos ', h('a', {href: '/'}, 'Apskaita'), '.')));

f.currency.addEventListener('change', renderEvents);
renderEvents(); showMarks(); recalc(); checkIsolation();
// The PDF reader is loaded now, so that an agreement can be read even after the network is switched off.
warmUp().catch(() => {});
