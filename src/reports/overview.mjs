// Apžvalga: the home page as status rows. Each row answers one question the bookkeeper or the owner has ("is the bank
// entered, and up to which day?", "what was filed, and what is due next?") with a colour: green – fine, yellow – to do,
// red – late. Which rows are shown, their order and the limits behind the colours are the company's own settings.
import {money} from '../lib/money.mjs';
import {taxCalendar} from '../tax/calendar.mjs';
import {monthClose} from './monthclose.mjs';
import {invoiceBalances} from '../ledger/balances.mjs';

const iso = (d) => d.toISOString().slice(0, 10);
const addDays = (s, n) => iso(new Date(Date.parse(`${s}T00:00:00Z`) + n * 86400000));
const monthIndex = (ym) => Number(ym.slice(0, 4)) * 12 + Number(ym.slice(5, 7)) - 1;
const monthEnd = (ym) => iso(new Date(Date.UTC(Number(ym.slice(0, 4)), Number(ym.slice(5, 7)), 0)));
const prevMonth = (ym, n = 1) => { const i = monthIndex(ym) - n; return `${Math.floor(i / 12)}-${String((i % 12) + 1).padStart(2, '0')}`; };
const lt = (v) => { const [a, b = '00'] = money.norm(v).split('.'); return `${a.replace(/\B(?=(\d{3})+(?!\d))/g, ' ')},${b}`; };
const worst = (levels) => (levels.includes('error') ? 'error' : levels.includes('warn') ? 'warn' : 'ok');

/** The limits behind the colours; a company changes them in "Tvarkyti eilutes". */
export const DEFAULT_LIMITS = {
  bankYellow: 1,   // months: month M must be entered by the end of month M+1
  bankRed: 6,      // months behind after which the bank row turns red
  lockYellow: 2,   // months: a month should be locked within two months
  lockRed: 6,
  soonDays: 7,     // a return due within this many days is yellow
  debtRedDays: 30, // an invoice overdue for longer is red
  payrollDay: 10,  // the day of the month by which last month's payroll should be approved
};
/** Every row the page knows, in the default order. `optional` rows appear only when they apply to the company. */
export const ROWS = [
  ['bank', 'Bankas suvestas iki'], ['documents', 'Dokumentai laukia peržiūros'], ['checks', 'Reikalinga patikra'],
  ['filing:FR0600', 'PVM deklaracija FR0600'], ['filing:ISAF', 'i.SAF registrai'], ['filing:FR0564', 'FR0564'], ['filing:GPM313', 'GPM313 deklaracija'], ['filing:SAM', 'SAM pranešimas Sodrai'],
  ['filing:MOKESCIAI_DU', 'GPM ir Sodros įmokos'], ['filing:PLN204', 'Pelno mokesčio deklaracija PLN204'], ['filing:RC_RINKINYS', 'Metinės ataskaitos Registrų centrui'],
  ['payroll', 'Atlyginimai paskaičiuoti'], ['receivables', 'Pradelstos pirkėjų skolos'], ['payables', 'Vėluojami mokėjimai tiekėjams'], ['depreciation', 'Nusidėvėjimas paskaičiuotas iki'], ['lock', 'Laikotarpis užrakintas iki'],
];
const KEYS = new Set(ROWS.map((r) => r[0]));

/** Settings as stored, made safe: unknown keys dropped, limits within sane bounds. */
export function cleanSettings(raw) {
  const s = raw && typeof raw === 'object' ? raw : {};
  const list = (v) => [...new Set((Array.isArray(v) ? v : []).filter((k) => KEYS.has(k)))];
  const limits = {};
  for (const [k, d] of Object.entries(DEFAULT_LIMITS)) {
    const n = Math.round(Number(s.limits?.[k]));
    limits[k] = Number.isFinite(n) && n >= 0 && n <= 366 ? n : d;
  }
  if (limits.bankRed < limits.bankYellow) limits.bankRed = limits.bankYellow;
  if (limits.lockRed < limits.lockYellow) limits.lockRed = limits.lockYellow;
  if (limits.payrollDay < 1 || limits.payrollDay > 28) limits.payrollDay = DEFAULT_LIMITS.payrollDay;
  return {hidden: list(s.hidden), order: list(s.order), limits};
}

/** How many whole months the books are behind: 0 – last month is done, 1 – the month before it is the last one done… */
export function monthsBehind(doneTo, today) {
  if (!doneTo) return null;
  const ym = doneTo.slice(0, 7), lastDone = doneTo >= monthEnd(ym) ? ym : prevMonth(ym);
  return Math.max(0, monthIndex(today.slice(0, 7)) - monthIndex(lastDone) - 1);
}
const byMonths = (behind, yellow, red) => (behind === null ? 'warn' : behind <= yellow ? 'ok' : behind <= red ? 'warn' : 'error');

export async function overview(db, {today}) {
  const company = (await db.query('SELECT locked_through, overview_settings FROM company_settings WHERE id=1')).rows[0];
  const settings = cleanSettings(company.overview_settings), L = settings.limits;
  const month = today.slice(0, 7), last = prevMonth(month);
  const rows = [];
  const add = (key, level, value, detail, link, items = []) => rows.push({key, title: ROWS.find((r) => r[0] === key)[1], level, value, detail, link, items});

  // Returns and payments: a year back (what was filed last) and a year ahead (what comes next).
  const all0 = await taxCalendar(db, {from: addDays(today, -400), to: addDays(today, 400), today});
  // What fell due before the company's books begin here is not this program's to chase.
  const began = (await db.query(`SELECT min(entry_date)::text AS d FROM journal_entries`)).rows[0].d;
  const before = (i) => !began || (i.period.length === 4 ? i.period < began.slice(0, 4) : i.period < began.slice(0, 7));
  const cal = {...all0, items: all0.items.filter((i) => !(i.status === 'overdue' && before(i)))};
  const open = cal.items.filter((i) => i.status !== 'filed');
  const pressing = (period) => open.filter((i) => (i.status === 'overdue' || i.daysLeft <= L.soonDays) && (!period || i.period === period || i.period <= period));

  // 1. Bank: the day up to which every account's statements are in and every operation is matched.
  const accounts = (await db.query(`SELECT b.id, b.name, b.iban, b.kind, (SELECT max(period_to) FROM bank_statements s WHERE s.bank_account_id=b.id)::text AS covered,
      (SELECT min(booking_date) FROM bank_transactions t WHERE t.bank_account_id=b.id AND t.status IN ('unmatched','proposed','needs_review'))::text AS first_open,
      (SELECT count(*) FROM bank_transactions t WHERE t.bank_account_id=b.id AND t.status IN ('unmatched','proposed','needs_review')) AS open_n
    FROM bank_accounts b WHERE b.active ORDER BY b.id`)).rows;
  if (accounts.length) {
    const per = accounts.map((a) => {
      const done = !a.covered ? null : a.first_open && a.first_open <= a.covered ? addDays(a.first_open, -1) : a.covered;
      const behind = monthsBehind(done, today);
      // A payment processor without statements is not something to chase; a bank account is.
      const level = !a.covered ? (a.kind === 'bank' ? 'warn' : 'ok') : byMonths(behind, L.bankYellow, L.bankRed);
      return {a, done, level, text: !a.covered ? `${a.name}: išrašų dar nėra` : `${a.name}: suvesta iki ${done}${Number(a.open_n) ? `, nesudengta operacijų – ${a.open_n} (nuo ${a.first_open})` : `, išrašai iki ${a.covered}`}`};
    });
    const dated = per.filter((p) => p.done).map((p) => p.done).sort();
    const level = worst(per.map((p) => p.level)), doneTo = dated[0] || null;
    const need = monthEnd(prevMonth(month, L.bankYellow + 1));
    add('bank', level, doneTo || 'išrašų nėra', level === 'ok' ? `Kitas terminas: ${monthEnd(last)} dienos operacijos – iki ${monthEnd(month)}.`
      : level === 'warn' ? `Turėjo būti suvesta bent iki ${need}. Įkelkite išrašus ir sudenkite operacijas.` : `Atsilikta daugiau nei ${L.bankRed} mėn. – bankas nesuvestas nuo ${doneTo || 'pradžios'}.`,
    '#/bankas', per.map((p) => ({text: p.text, level: p.level, link: `#/bankas?account=${p.a.id}`})));
  }

  // 2. Documents waiting in the inbox. Red once a return that needs them is due.
  const docs = (await db.query(`SELECT count(*) FILTER (WHERE processing_status='needs_review') AS review, count(*) FILTER (WHERE processing_status='ready') AS ready,
      count(*) FILTER (WHERE processing_status='failed') AS failed, min(created_at)::date::text AS oldest FROM documents
    WHERE workflow='invoice' AND NOT archived AND processing_status IN ('needs_review','ready','failed')`)).rows[0];
  const waiting = Number(docs.review) + Number(docs.ready) + Number(docs.failed);
  const due = pressing();
  add('documents', !waiting ? 'ok' : due.length ? 'error' : 'warn', String(waiting),
    !waiting ? 'Visi įkelti dokumentai užregistruoti.' : due.length ? `Jau reikia teikti: ${due[0].title} (${due[0].period}) iki ${due[0].due}, o dokumentai dar neužregistruoti.` : `Seniausias įkeltas ${docs.oldest}. Artimiausias terminas dar nesuėjo.`,
    '#/deze', [Number(docs.review) ? {text: `Peržiūrėti: ${docs.review}`, level: 'warn', link: '#/deze'} : null, Number(docs.ready) ? {text: `Paruošta patvirtinti: ${docs.ready}`, level: 'warn', link: '#/deze'} : null,
      Number(docs.failed) ? {text: `Nepavyko perskaityti: ${docs.failed}`, level: 'error', link: '#/deze'} : null].filter(Boolean));

  // 3. Checks of the month that has ended (the month-close list). Red when that month's returns are already due.
  const mc = await monthClose(db, {period: last, today});
  const found = mc.items.filter((i) => i.level === 'error' || i.level === 'warn');
  const lastDue = pressing(last).filter((i) => i.period === last);
  add('checks', !found.length ? 'ok' : lastDue.length ? 'error' : 'warn', String(found.length),
    !found.length ? `${last} mėnesio patikros be pastabų.` : lastDue.length ? `${last}: jau reikia teikti ${lastDue[0].title} (iki ${lastDue[0].due}), o patikros dar nesutvarkytos.` : `${last}: sutvarkykite iki artimiausio termino.`,
    `#/menesio-uzdarymas?period=${last}`, found.slice(0, 8).map((i) => ({text: `${i.title}${i.message ? ` – ${i.message}` : ''}`.slice(0, 220), level: i.level, link: i.link || `#/menesio-uzdarymas?period=${last}`})));

  // 4. One row per return or payment the company has.
  for (const form of [...new Set(cal.items.map((i) => i.form))]) {
    const key = `filing:${form}`;
    if (!KEYS.has(key)) continue;
    const mine = cal.items.filter((i) => i.form === form), late = mine.filter((i) => i.status === 'overdue'), next = mine.find((i) => i.status !== 'filed' && i.status !== 'overdue');
    const filed = mine.filter((i) => i.status === 'filed').sort((a, b) => (a.period < b.period ? 1 : -1))[0];
    const level = late.length ? 'error' : next && next.daysLeft <= L.soonDays ? 'warn' : 'ok';
    const act = (i) => ({text: `Už ${i.period} – iki ${i.due}${i.status === 'overdue' ? ` (vėluoja ${-i.daysLeft} d.)` : ` (liko ${i.daysLeft} d.)`}`, level: i.status === 'overdue' ? 'error' : i.daysLeft <= L.soonDays ? 'warn' : 'ok', link: i.link,
      filing: {form: i.form, period: i.period, title: i.title, payment: i.payment}});
    add(key, level, filed ? `${mine[0].payment ? 'Sumokėta' : 'Pateikta'} už ${filed.period}` : 'Dar nepažymėta',
      late.length ? `Vėluoja: ${late.length > 3 ? `${late.length} laikotarpiai nuo ${late[0].period}` : `už ${late.map((i) => i.period).join(', ')}`}.${next ? ` Kita – už ${next.period} iki ${next.due}.` : ''}` : next ? `Kita – už ${next.period} iki ${next.due} (liko ${next.daysLeft} d.).` : 'Artimiausiu metu teikti nereikia.',
      mine[0].link, [...late.slice(-5), ...(next ? [next] : [])].map(act));
    if (late.length > 1) rows[rows.length - 1].lateAll = late.map((i) => ({form: i.form, period: i.period, due: i.due}));
  }

  // 5. Payroll of the month that has ended.
  const staff = Number((await db.query('SELECT count(*) AS n FROM employees WHERE active')).rows[0].n);
  if (staff) {
    const run = (await db.query('SELECT status FROM payroll_runs WHERE period=$1', [last])).rows[0];
    const done = run?.status === 'approved', lateNow = Number(today.slice(8, 10)) > L.payrollDay;
    add('payroll', done ? 'ok' : lateNow ? 'error' : 'warn', done ? last : run ? `${last} – juodraštis` : `${last} – nepaskaičiuota`,
      done ? `${last} žiniaraštis patvirtintas.` : `${last} žiniaraštis turi būti patvirtintas iki ${month}-${String(L.payrollDay).padStart(2, '0')}.`, '#/atlyginimai');
  }

  // 6. Customers who are late, and suppliers we are late to.
  for (const [key, register, link, none] of [['receivables', 'sales', `#/ataskaitos/gautinos?asOf=${today}`, 'Pradelstų pirkėjų sąskaitų nėra.'], ['payables', 'purchase', `#/ataskaitos/moketinos?asOf=${today}`, 'Vėluojamų mokėjimų tiekėjams nėra.']]) {
    const lateInv = (await invoiceBalances(db, {register, asOf: today, openOnly: true, limit: 100000})).filter((r) => r.due_date && String(r.due_date).slice(0, 10) < today);
    const days = (r) => Math.round((Date.parse(today) - Date.parse(String(r.due_date).slice(0, 10))) / 86400000);
    const maxDays = lateInv.reduce((m, r) => Math.max(m, days(r)), 0), sum = money.sum(lateInv.map((r) => r.outstanding));
    add(key, !lateInv.length ? 'ok' : maxDays > L.debtRedDays ? 'error' : 'warn', lateInv.length ? `${lt(sum)} EUR` : '0',
      lateInv.length ? `${lateInv.length} sąsk., ilgiausiai vėluoja ${maxDays} d.` : none, link,
      lateInv.sort((a, b) => days(b) - days(a)).slice(0, 6).map((r) => ({text: `${r.counterparty_name || ''} ${r.series || ''}${r.number || ''} – ${lt(r.outstanding)} EUR, vėluoja ${days(r)} d.`.trim(), level: days(r) > L.debtRedDays ? 'error' : 'warn', link: key === 'receivables' ? `#/priminimas?counterparty=${r.counterparty_id}` : link})));
  }

  // 7. Depreciation, when the company has assets in use.
  const assets = Number((await db.query(`SELECT count(*) AS n FROM fixed_assets WHERE status='active'`)).rows[0].n);
  if (assets) {
    const dep = (await db.query(`SELECT max(period) AS p FROM depreciation_runs WHERE status='posted'`)).rows[0].p;
    const behind = dep ? Math.max(0, monthIndex(month) - monthIndex(dep) - 1) : null;
    add('depreciation', dep === null ? 'warn' : behind === 0 ? 'ok' : behind <= 3 ? 'warn' : 'error', dep || 'neskaičiuota',
      behind === 0 ? `Kitas skaičiavimas – už ${month}.` : dep ? `Nepaskaičiuota už ${behind} mėn. (iki ${last}).` : 'Turto yra, o nusidėvėjimas dar neskaičiuotas.', '#/turtas/nusidevejimas');
  }

  // 8. The day up to which the books are locked.
  const locked = company.locked_through ? iso(new Date(company.locked_through)) : null;
  const lb = monthsBehind(locked, today);
  add('lock', byMonths(lb, L.lockYellow, L.lockRed), locked || 'neužrakinta', locked ? (lb <= L.lockYellow ? 'Užrakinti laikotarpiai apsaugoti nuo pakeitimų.' : `Sutvarkytus mėnesius užrakinkite – paskutinis užrakintas ${locked.slice(0, 7)}.`) : 'Sutvarkytus mėnesius užrakinkite, kad jų niekas netyčia nepakeistų.', '#/nustatymai/laikotarpiai');

  // The company's own order and choice of rows.
  const pos = (k) => { const i = settings.order.indexOf(k); return i < 0 ? 1000 + ROWS.findIndex((r) => r[0] === k) : i; };
  const all = rows.sort((a, b) => pos(a.key) - pos(b.key));
  const shown = all.filter((r) => !settings.hidden.includes(r.key));
  return {today, rows: shown, summary: {error: shown.filter((r) => r.level === 'error').length, warn: shown.filter((r) => r.level === 'warn').length, ok: shown.filter((r) => r.level === 'ok').length},
    available: all.map((r) => ({key: r.key, title: r.title, hidden: settings.hidden.includes(r.key)})), settings};
}
