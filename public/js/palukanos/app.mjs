// The public interest calculator. Runs entirely in this page: the agreement is read, its terms are found, interest
// is calculated and the Excel file is built here, with the program's own modules. The page's policy
// (connect-src 'none') makes the browser refuse any attempt to send data, and the page checks that at start.
import {calcInterest, BASES} from '/palukanos/lib/loans/interest.mjs';
import {parseLoanContract} from '/palukanos/lib/loans/contract-parser.mjs';
import {interestReportWorkbook} from '/palukanos/lib/loans/interest-report.xlsx.mjs';
import {readAgreement, warmUp} from '/palukanos/read.mjs';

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
  for (const kid of kids.flat(3)) if (kid !== null && kid !== undefined && kid !== false) el.append(kid);
  return el;
}
const clear = (el, ...kids) => { el.replaceChildren(...kids.flat(3).filter((k) => k !== null && k !== undefined && k !== false)); return el; };
const today = () => new Intl.DateTimeFormat('sv-SE').format(new Date());
const money = (v) => new Intl.NumberFormat('lt-LT', {minimumFractionDigits: 2, maximumFractionDigits: 2}).format(Number(v));
const pct = (v) => `${String(Number(v)).replace('.', ',')} %`;
const ISO = /^\d{4}-\d{2}-\d{2}$/;
/** "10 000,50" → "10000.50"; '' when it is not a number. */
const num = (v) => { const t = String(v ?? '').replace(/[\s  ]/g, '').replace(',', '.'); return /^\d+(\.\d+)?$/.test(t) ? t : ''; };

/** A passage cut out of the agreement by position: shown from a whole word to a whole word. */
const passage = (q) => { const t = String(q).replace(/\s+/g, ' ').trim(); return t.length < 60 ? `„${t}“` : `„…${t.replace(/^\S*\s/, '').replace(/\s\S*$/, '')}…“`; };
const KINDS = {disbursement: 'Pinigų gavimas (išmokėjimas)', repayment: 'Paskolos grąžinimas', rate_change: 'Palūkanų normos pakeitimas', interest_payment: 'Palūkanų mokėjimas'};
let seq = 0;
const newEvent = (kind = 'disbursement', v = {}) => ({id: ++seq, kind, date: v.date || '', amount: v.amount || '', rate: v.rate || ''});
let events = [newEvent()];
let evidence = {}, fromDoc = new Set(), docInfo = null, lastCalc = null;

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
const hints = {};   // field → the element under it that quotes the agreement
const field = (key, label, control, help) => {
  hints[key] = h('p', {class: 'quote', hidden: true});
  return h('div', {class: 'field', 'data-field': key}, h('label', {for: control.id}, label), control, help ? h('p', {class: 'help'}, help) : null, hints[key]);
};
function showEvidence() {
  for (const [key, el] of Object.entries(hints)) {
    const q = evidence[key];
    el.hidden = !q;
    clear(el, q ? [h('span', {class: 'quote-tag'}, 'Iš sutarties: '), passage(q)] : []);
    el.parentElement.classList.toggle('from-doc', fromDoc.has(key));
  }
}
for (const [key, el] of Object.entries(f)) el.addEventListener('input', () => { fromDoc.delete(key); showEvidence(); recalc(); });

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
    date.addEventListener('input', () => { e.date = date.value; if (i === 0) fromDoc.delete('firstDate'); recalc(); });
    amount.addEventListener('input', () => { if (e.kind === 'rate_change') e.rate = amount.value; else e.amount = amount.value; if (i === 0) fromDoc.delete('principal'); recalc(); });
    const quote = i === 0 && (evidence.principal || evidence.firstDate) ? h('p', {class: 'quote'}, h('span', {class: 'quote-tag'}, 'Iš sutarties: '), passage(evidence.principal || evidence.firstDate)) : null;
    if (i === 0 && fromDoc.has('principal')) amount.classList.add('read');
    if (i === 0 && fromDoc.has('firstDate')) date.classList.add('read');
    amount.addEventListener('input', () => amount.classList.remove('read')); date.addEventListener('input', () => date.classList.remove('read'));
    return h('div', {class: 'event'},
      h('div', {class: 'event-row'}, kind, date, amount, h('span', {class: 'unit'}, isRate ? '%' : f.currency.value),
        events.length > 1 ? h('button', {type: 'button', class: 'icon-btn', title: 'Pašalinti eilutę', 'aria-label': 'Pašalinti eilutę', onclick: () => { events = events.filter((x) => x !== e); renderEvents(); recalc(); }}, '×') : h('span', {class: 'icon-gap'})),
      quote);
  }));
}
const addEvent = (kind) => { events.push(newEvent(kind)); renderEvents(); recalc(); eventsBox.lastElementChild?.querySelector('input[type=date]')?.focus(); };

// ---------------------------------------------------------------- the agreement
const dropNote = h('p', {class: 'drop-note'});
const fileInput = h('input', {type: 'file', id: 'file', accept: '.pdf,.docx,.txt,application/pdf,application/vnd.openxmlformats-officedocument.wordprocessingml.document', hidden: true});
const docBox = h('div', {class: 'doc-result', hidden: true});
const drop = h('div', {class: 'drop', role: 'button', tabindex: '0', 'aria-label': 'Įkelti paskolos sutartį'},
  h('strong', null, 'Įtempkite sutartį čia arba spustelėkite'),
  h('span', null, 'PDF (su tekstu) arba DOCX. Failas atidaromas tik šiame naršyklės lange – niekur nesiunčiamas.'), dropNote);
drop.addEventListener('click', () => fileInput.click());
drop.addEventListener('keydown', (e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); fileInput.click(); } });
for (const ev of ['dragenter', 'dragover']) drop.addEventListener(ev, (e) => { e.preventDefault(); drop.classList.add('over'); });
for (const ev of ['dragleave', 'drop']) drop.addEventListener(ev, (e) => { e.preventDefault(); drop.classList.remove('over'); });
drop.addEventListener('drop', (e) => { const file = e.dataTransfer?.files?.[0]; if (file) takeFile(file); });
fileInput.addEventListener('change', () => { const file = fileInput.files?.[0]; fileInput.value = ''; if (file) takeFile(file); });
// A file dropped beside the area must not make the browser navigate to it.
for (const ev of ['dragover', 'drop']) window.addEventListener(ev, (e) => e.preventDefault());

const FOUND = {principal: 'Paskolos suma', rate: 'Metinė palūkanų norma', basis: 'Dienų skaičiavimo bazė', contractDate: 'Sutarties data', maturity: 'Grąžinimo terminas', firstDate: 'Numatyta išmokėjimo diena', contractNo: 'Sutarties numeris', lender: 'Paskolos davėjas', borrower: 'Paskolos gavėjas'};
async function takeFile(file) {
  dropNote.className = 'drop-note'; dropNote.textContent = `Skaitoma „${file.name}“…`;
  try {
    const doc = await readAgreement(file);
    const {fields: x, evidence: ev, warnings} = parseLoanContract(doc.text, {});
    evidence = {}; fromDoc = new Set();
    const set = (key, value, quote, apply) => { if (value === null || value === undefined || value === '') return; apply(value); fromDoc.add(key); if (quote) evidence[key] = quote; };
    set('principal', x.principal, ev.principal, (v) => { events[0].kind = 'disbursement'; events[0].amount = String(v).replace('.', ','); });
    if (x.currency && [...f.currency.options].some((o) => o.value === x.currency)) f.currency.value = x.currency;
    set('rate', x.rate, ev.rate, (v) => { f.rate.value = String(v).replace('.', ','); });
    set('basis', x.basis, ev.basis, (v) => { f.basis.value = v; });
    set('contractDate', x.contractDate, ev.contractDate, (v) => { f.contractDate.value = v; });
    set('maturity', x.maturityDate, ev.maturityDate, (v) => { f.maturity.value = v; });
    set('firstDate', x.plannedDisbursement, ev.plannedDisbursement, (v) => { events[0].date = v; });
    set('contractNo', x.contractNo, ev.contractNo, (v) => { f.contractNo.value = v; });
    set('lender', x.lender?.name, ev.lender, (v) => { f.lender.value = v; });
    set('borrower', x.borrower?.name, ev.borrower, (v) => { f.borrower.value = v; });
    const found = Object.keys(FOUND).filter((k) => fromDoc.has(k)), missing = ['principal', 'rate'].filter((k) => !fromDoc.has(k));
    // The program's hints about its own company and bank do not apply here.
    const notes = warnings.filter((w) => !/banko operacij|ar įmonė paskolą gavo/.test(w));
    if (!events[0].date) notes.push('Palūkanos skaičiuojamos nuo dienos, kai pinigai faktiškai gauti – įrašykite ją prie „Pinigų gavimas“ (sutarties pasirašymo diena netinka).');
    docInfo = {name: file.name, kind: doc.kind, pages: doc.pages};
    clear(docBox,
      h('div', {class: 'doc-head'}, h('strong', null, file.name), h('span', {class: 'muted'}, ` · ${doc.kind}${doc.pages ? `, ${doc.pages} psl.` : ''}`),
        h('button', {type: 'button', class: 'link-btn', onclick: forgetFile}, 'Pamiršti failą')),
      found.length ? h('p', null, h('span', {class: 'ok-mark'}, '✓ '), `Sutartyje rasta: ${found.map((k) => FOUND[k].toLowerCase()).join(', ')}. Užpildyti laukai pažymėti – patikrinkite juos.`)
        : h('p', {class: 'warn'}, 'Sutarties sąlygų atpažinti nepavyko – suveskite jas ranka.'),
      missing.length && found.length ? h('p', {class: 'warn'}, `Nerasta: ${missing.map((k) => FOUND[k].toLowerCase()).join(', ')} – įrašykite.`) : null,
      notes.length ? h('ul', {class: 'notes'}, notes.map((w) => h('li', null, w))) : null);
    docBox.hidden = false; dropNote.textContent = '';
    renderEvents(); showEvidence(); recalc();
  } catch (e) {
    dropNote.className = 'drop-note error'; dropNote.textContent = e?.message || 'Failo perskaityti nepavyko.';
  }
}
function forgetFile() { docInfo = null; evidence = {}; fromDoc = new Set(); docBox.hidden = true; clear(docBox); dropNote.textContent = ''; renderEvents(); showEvidence(); }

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
    clear(result, untouched ? h('p', {class: 'muted'}, 'Įkelkite sutartį arba įrašykite sumą, pinigų gavimo dieną ir palūkanų normą – rezultatas atsiras čia.')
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
    h('p', {class: 'help'}, `Skaičiuojama: likutis × metinė norma × dienos / metų dienos (${BASES[x.basis]}). Nuo ${x.first} iki ${x.asOf} imtinai; grąžinimo diena ${x.includeLastDay ? 'įskaičiuojama' : 'neįskaičiuojama'}. Kiekvieno laikotarpio palūkanos laikomos 1/10 000 cento tikslumu, apvalinama tik bendra suma.`),
    h('div', {class: 'actions'}, h('button', {type: 'button', class: 'btn primary', id: 'excel', onclick: downloadExcel}, 'Atsisiųsti Excel'), h('button', {type: 'button', class: 'btn', onclick: () => window.print()}, 'Spausdinti'),
      h('span', {class: 'help', id: 'excel-note'}, 'Excel failas sukuriamas šiame lange – su formulėmis, kad galėtumėte patikrinti.')));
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
  events = [newEvent()]; forgetFile(); renderEvents(); recalc();
}

// ---------------------------------------------------------------- "nothing leaves this page", checked
const proof = h('p', {class: 'proof'}, 'Tikrinama…');
async function checkIsolation() {
  // The page tries to reach its own server. Under its policy the browser must refuse – if it does not, the visitor is told.
  let leaked = false;
  try { await fetch(`/palukanos?patikra=${Date.now()}`, {method: 'HEAD', cache: 'no-store'}); leaked = true; } catch { /* refused, as it must be */ }
  if (leaked) { proof.className = 'proof bad'; proof.textContent = 'Dėmesio: šiame lange siuntimo apsauga neįsijungė. Sutarties nekelkite – pildykite ranka ir praneškite mums.'; }
  else { proof.className = 'proof ok'; clear(proof, h('strong', null, '✓ Patikrinta: '), 'puslapis ką tik pabandė prisijungti prie serverio, ir jūsų naršyklė tai užblokavo. Taip bus su bet kokiu siuntimu.'); }
}

// ---------------------------------------------------------------- the page
clear(root,
  h('header', {class: 'top'}, h('div', {class: 'wrap'}, h('h1', null, 'Paskolos palūkanų skaičiuoklė'),
    h('p', {class: 'lead'}, 'Įkelkite paskolos sutartį arba suveskite sąlygas – gausite palūkanas pagal laikotarpius ir Excel ataskaitą su formulėmis.'))),
  h('main', {class: 'wrap'},
    h('section', {class: 'privacy', 'aria-label': 'Privatumas'},
      h('h2', null, 'Jūsų sutartis nepalieka šio kompiuterio'),
      h('p', null, 'Sutartis perskaitoma, palūkanos suskaičiuojamos ir Excel failas sukuriamas ', h('strong', null, 'jūsų naršyklėje'), '. Į mūsų ar kieno nors kito serverį nesiunčiama nieko: nei failas, nei jo tekstas, nei įvesti skaičiai. Dirbtinis intelektas sutarties neskaito.'),
      proof,
      h('details', null, h('summary', null, 'Kaip tuo įsitikinti pačiam'),
        h('ul', null,
          h('li', null, 'Atsidarius puslapiui išjunkite internetą (arba įjunkite lėktuvo režimą) – skaičiuoklė veiks toliau, sutartį perskaitys ir Excel sukurs.'),
          h('li', null, 'Naršyklės kūrėjo įrankiuose (F12 → „Network“) įkėlus sutartį neatsiras nė vienos užklausos.'),
          h('li', null, 'Puslapis pateikiamas su taisykle „connect-src \'none\'“ – ja naršyklė pati uždraudžia šiam puslapiui bet kokį ryšį. Uždarius kortelę nieko nelieka: duomenys niekur neišsaugomi.')))),
    h('section', {class: 'card'}, h('h2', null, h('span', {class: 'step'}, '1'), 'Sutartis ', h('span', {class: 'optional'}, 'nebūtina')), drop, fileInput, docBox),
    h('section', {class: 'card'}, h('h2', null, h('span', {class: 'step'}, '2'), 'Paskolos sąlygos'),
      h('div', {class: 'grid'},
        field('rate', 'Metinė palūkanų norma, %', f.rate),
        field('basis', 'Dienų skaičiavimo bazė', f.basis, 'Jei sutartyje nenurodyta, dažniausiai taikomos faktinės dienos.'),
        field('asOf', 'Skaičiuoti iki (imtinai)', f.asOf),
        field('maturity', 'Grąžinimo terminas', f.maturity, h('button', {type: 'button', class: 'link-btn', onclick: () => { if (f.maturity.value) { f.asOf.value = f.maturity.value; recalc(); } }}, 'Skaičiuoti iki termino')),
        field('currency', 'Valiuta', f.currency)),
      h('label', {class: 'check'}, f.lastDay, h('span', null, 'Įskaičiuoti grąžinimo dieną ', h('span', {class: 'muted'}, '(už dieną, kurią paskola grąžinama, palūkanos dar skaičiuojamos)'))),
      h('details', {class: 'more'}, h('summary', null, 'Šalys ir sutarties numeris (Excel antraštei)'),
        h('div', {class: 'grid'}, field('lender', 'Paskolos davėjas', f.lender), field('borrower', 'Paskolos gavėjas', f.borrower), field('contractNo', 'Sutarties Nr.', f.contractNo), field('contractDate', 'Sutarties data', f.contractDate)))),
    h('section', {class: 'card'}, h('h2', null, h('span', {class: 'step'}, '3'), 'Pinigų judėjimas'),
      h('p', {class: 'help'}, 'Palūkanos skaičiuojamos nuo dienos, kai pinigai faktiškai gauti, – ne nuo sutarties pasirašymo. Jei paskola išmokėta ar grąžinta dalimis, pridėkite kiekvieną mokėjimą.'),
      eventsBox,
      h('div', {class: 'actions'}, h('button', {type: 'button', class: 'btn', onclick: () => addEvent('disbursement')}, '+ Gavimas'), h('button', {type: 'button', class: 'btn', onclick: () => addEvent('repayment')}, '+ Grąžinimas'),
        h('button', {type: 'button', class: 'btn', onclick: () => addEvent('rate_change')}, '+ Normos pakeitimas'), h('button', {type: 'button', class: 'btn', onclick: () => addEvent('interest_payment')}, '+ Palūkanų mokėjimas'))),
    h('section', {class: 'card'}, h('h2', null, h('span', {class: 'step'}, '4'), 'Rezultatas'), result),
    h('p', {class: 'foot-actions'}, h('button', {type: 'button', class: 'link-btn', onclick: reset}, 'Išvalyti viską'))),
  h('footer', {class: 'wrap foot'},
    h('p', null, 'Skaičiuoklė pateikia aritmetinį rezultatą pagal jūsų įvestas sąlygas ir nėra teisinė ar mokestinė konsultacija. Sutartį visada patikrinkite pats: automatinis skaitymas gali suklysti.'),
    h('p', null, 'Tai įrankis iš buhalterinės apskaitos programos ', h('a', {href: '/'}, 'Apskaita'), ', kurioje paskolos, palūkanų priskaitymai ir jų įrašai vedami kartu su visa įmonės apskaita.')));

f.currency.addEventListener('change', renderEvents);
renderEvents(); showEvidence(); recalc(); checkIsolation();
// The PDF reader is loaded now, so that an agreement can be read even after the network is switched off.
warmUp().catch(() => {});
