// GPM313 – mėnesinė pajamų mokesčio deklaracija (version 01, VMI order VA-121), as in VMI EDS.
// Filed for the month in which payouts were made (by the 15th of the next month):
//   5 – A class employment payouts paid in the month, before NPD, GPM, VSD and PSD;
//   6 / 7 – GPM withheld from payouts made up to the 15th / after the 15th of the month;
//   8–12 – non-employment A class and B class payouts: not from payroll, typed in on the form.
import {AppError} from '../db.mjs';
import {money, toUnits, fromUnits, divRound} from '../lib/money.mjs';
import {edsLayout} from './eds-forms.mjs';

export const GPM313 = edsLayout('GPM313');
const comma = (v) => (money.isZero(v) ? '' : money.norm(v).replace('.', ','));

export async function gpm313Values(db, {year, month}) {
  const company = (await db.query('SELECT * FROM company_settings WHERE id=1')).rows[0];
  const ym = `${year}-${String(month).padStart(2, '0')}`;
  // Payouts by the date they were really paid: the run's pay date, or a line's own date (final settlement on leaving).
  const paid = (await db.query(`SELECT r.id, r.period, r.status, to_char(coalesce(l.payment_date, r.payment_date), 'YYYY-MM-DD') AS payment_date,
      coalesce(sum(l.gross),0) AS gross, coalesce(sum(l.gpm),0) AS gpm, count(l.id) AS n, bool_or(l.payment_date IS NOT NULL) AS own_date
    FROM payroll_runs r JOIN payroll_lines l ON l.run_id=r.id
    WHERE to_char(coalesce(l.payment_date, r.payment_date), 'YYYY-MM')=$1 AND NOT EXISTS (SELECT 1 FROM payroll_payments p WHERE p.line_id=l.id)
    GROUP BY r.id, 4 ORDER BY 4, r.period`, [ym])).rows
    .map((r) => ({...r, gross: money.norm(r.gross), gpm: money.norm(r.gpm)}));
  // Employees with pay-outs entered: each pay-out carries its share of the line's gross pay and income tax (by the
  // net amount paid; the pay-out that completes the net takes the rest, so a fully paid line is declared in full).
  const lines = (await db.query(`SELECT l.id, l.gross, l.gpm, l.net, r.id AS run_id, r.period, r.status FROM payroll_lines l JOIN payroll_runs r ON r.id=l.run_id
    WHERE EXISTS (SELECT 1 FROM payroll_payments p WHERE p.line_id=l.id AND to_char(p.pay_date, 'YYYY-MM')=$1)`, [ym])).rows;
  const payouts = lines.length ? (await db.query(`SELECT line_id, to_char(pay_date, 'YYYY-MM-DD') AS d, amount FROM payroll_payments WHERE line_id = ANY($1::bigint[]) ORDER BY pay_date, id`, [lines.map((l) => l.id)])).rows : [];
  const byPayout = new Map();
  for (const l of lines) {
    const net = toUnits(l.net), gross = toUnits(l.gross), gpm = toUnits(l.gpm);
    if (net <= 0n) continue;
    let cum = 0n, g0 = 0n, t0 = 0n;
    for (const p of payouts.filter((x) => String(x.line_id) === String(l.id))) {
      cum += toUnits(p.amount);
      const part = cum > net ? net : cum;
      const g1 = divRound(gross * part, net), t1 = divRound(gpm * part, net);
      if (p.d.slice(0, 7) === ym) {
        const k = `${l.run_id}|${p.d}`, cur = byPayout.get(k) || {id: l.run_id, period: l.period, status: l.status, payment_date: p.d, gross: 0n, gpm: 0n, n: 0, own_date: false, payout: true};
        cur.gross += g1 - g0; cur.gpm += t1 - t0; cur.n++;
        byPayout.set(k, cur);
      }
      g0 = g1; t0 = t1;
    }
  }
  const runs = [...paid, ...[...byPayout.values()].map((r) => ({...r, gross: fromUnits(r.gross, 2), gpm: fromUnits(r.gpm, 2)}))].sort((a, b) => (a.payment_date < b.payment_date ? -1 : a.payment_date > b.payment_date ? 1 : a.period < b.period ? -1 : 1));
  const approved = runs.filter((r) => r.status === 'approved');
  const early = approved.filter((r) => Number(r.payment_date.slice(8, 10)) <= 15), late = approved.filter((r) => Number(r.payment_date.slice(8, 10)) > 15);
  const v = Object.fromEntries(GPM313.fields.map((f) => [f.name, '']));
  Object.assign(v, {
    B_FormNr: 'GPM313', B_FormVerNr: '01', B_MM_ID: String(company.company_code || '').replace(/\D/g, ''),
    B_MM_Pavadinimas: [company.legal_form && !company.name.startsWith(company.legal_form) ? company.legal_form : '', company.name].filter(Boolean).join(' ').slice(0, 58),
    B_ML_Metai: String(year), B_ML_Menuo: String(Number(month)),
    G5: comma(money.sum(approved.map((r) => r.gross))), G6: comma(money.sum(early.map((r) => r.gpm))), G7: comma(money.sum(late.map((r) => r.gpm))),
  });
  const notes = [];
  if (runs.some((r) => r.status !== 'approved')) notes.push(`Nepatvirtinti žiniaraščiai, kurių išmokėjimo data ${ym}, neįtraukti: ${runs.filter((r) => r.status !== 'approved').map((r) => r.period).join(', ')}.`);
  if (approved.some((r) => r.own_date)) notes.push('Įtraukti ir atleistų darbuotojų galutiniai atsiskaitymai, išmokėti atleidimo dieną.');
  if (!approved.length) notes.push(`Žiniaraščių su išmokėjimo data ${ym} nėra – deklaracija pildoma pagal išmokėjimo mėnesį (pvz. rugsėjo DU, išmokėtas spalio 5 d., deklaruojamas spalio GPM313).`);
  if (approved.some((r) => r.payout)) notes.push('Darbuotojų, kuriems žiniaraštyje įvesti išmokėjimai (data ir suma), bruto ir GPM priskirti išmokėjimo mėnesiui ir mėnesio pusei proporcingai išmokėtai neto sumai.');
  notes.push('Darbuotojams be įvestų išmokėjimų visa suma laikoma išmokėta žiniaraščio išmokėjimo dieną (avansas – kartu). Jei avansą mokėjote kitą mėnesį ar kitą mėnesio pusę, žiniaraštyje įveskite išmokėjimus pagal datas.');
  notes.push('8–12 laukelius (su darbo santykiais nesusijusios A klasės ir B klasės išmokos: autoriniai, nuoma ir kt.) įrašykite patys.');
  return {values: v, runs, notes, company: {name: company.name, code: company.company_code}};
}

/** Edits typed on the form: amounts with up to 2 decimals (comma), not negative. */
export function applyGpm313Edits(values, edits = {}) {
  const v = {...values};
  for (const [name, raw] of Object.entries(edits || {})) {
    const f = GPM313.fields.find((x) => x.name === name);
    if (!f) throw new AppError(400, 'field', `Nežinomas laukelis ${name}.`);
    if (f.readOnly || ['B_MM_ID', 'B_ML_Metai', 'B_ML_Menuo'].includes(name)) continue;
    const x = String(raw ?? '').trim().replace(/\s/g, '');
    if (f.type === 'Decimal') {
      if (x !== '' && !/^\d+([.,]\d{1,2})?$/.test(x)) throw new AppError(400, 'amount', `Laukelyje ${name.replace('G', '')} – suma eurais (pvz. 1234,56).`);
      if (x.replace(/[.,]\d*$/, '').length > f.cells.length - 2) throw new AppError(400, 'amount', `Laukelio ${name.replace('G', '')} suma per didelė.`);
      v[name] = x === '' ? '' : comma(x.replace(',', '.'));
      continue;
    }
    v[name] = String(raw ?? '').trim().slice(0, f.cells?.length || 255);
  }
  return v;
}
