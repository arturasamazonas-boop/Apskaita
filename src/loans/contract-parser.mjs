// Paskolos sutarties skaitymas: finds the loan amount, the annual interest rate, the day-count basis, the dates,
// the contract number and the parties in the text of a loan agreement (Lithuanian or English). Every value comes
// with the text it was read from; nothing is saved until the user confirms it.

const MONTHS = {sausio: 1, vasario: 2, kovo: 3, balandžio: 4, gegužės: 5, birželio: 6, liepos: 7, rugpjūčio: 8, rugsėjo: 9, spalio: 10, lapkričio: 11, gruodžio: 12};
const CCY = {eur: 'EUR', 'eurų': 'EUR', 'eurai': 'EUR', 'euro': 'EUR', 'eurus': 'EUR', '€': 'EUR', usd: 'USD', '$': 'USD', 'jav dolerių': 'USD', 'dolerių': 'USD', gbp: 'GBP', '£': 'GBP', 'svarų': 'GBP', pln: 'PLN', 'zlotų': 'PLN',
  chf: 'CHF', 'frankų': 'CHF', sek: 'SEK', nok: 'NOK', dkk: 'DKK', czk: 'CZK'};
const pad = (n) => String(n).padStart(2, '0');
const validDate = (y, m, d) => { const t = new Date(Date.UTC(y, m - 1, d)); return t.getUTCFullYear() === y && t.getUTCMonth() === m - 1 && t.getUTCDate() === d ? `${y}-${pad(m)}-${pad(d)}` : null; };

/** "10 000,50" / "10.000,50" / "10,000.50" / "10000" → "10000.50" (or null). */
export function parseAmount(raw) {
  let s = String(raw).replace(/[\s  ']/g, '');
  if (!/\d/.test(s)) return null;
  if (/^\d{1,3}([.,])\d{3}(\1\d{3})+$/.test(s)) s = s.replace(/[.,]/g, ''); // "1.000.000", "1,000,000"
  const lastComma = s.lastIndexOf(','), lastDot = s.lastIndexOf('.');
  const decSep = lastComma > lastDot ? ',' : '.';
  const decPos = Math.max(lastComma, lastDot);
  if (decPos >= 0 && s.length - decPos - 1 === 3 && s.split(decSep).length === 2 && !(decSep === ',' && lastDot >= 0)) {
    // "10.000" or "10,000": a thousands separator, not decimals.
    s = s.replace(/[.,]/g, '');
  } else if (decPos >= 0) {
    s = s.slice(0, decPos).replace(/[.,]/g, '') + '.' + s.slice(decPos + 1);
  }
  return /^\d+(\.\d{1,2})?$/.test(s) ? (s.includes('.') ? s.padEnd(s.indexOf('.') + 3, '0') : `${s}.00`) : null;
}

function findDates(text) {
  const out = [];
  const add = (index, raw, date) => { if (date) out.push({index, raw, date}); };
  for (const m of text.matchAll(/\b(20\d{2}|19\d{2})[-.\/](\d{1,2})[-.\/](\d{1,2})\b/g)) add(m.index, m[0], validDate(+m[1], +m[2], +m[3]));
  for (const m of text.matchAll(/\b(\d{1,2})[.\/](\d{1,2})[.\/](20\d{2})\b/g)) add(m.index, m[0], validDate(+m[3], +m[2], +m[1]));
  for (const m of text.matchAll(/\b(20\d{2})\s*m\.?\s*([a-ząčęėįšųūž]+)\s*(?:mėn\.?\s*)?(\d{1,2})\s*d\.?/gi)) add(m.index, m[0], MONTHS[m[2].toLowerCase()] ? validDate(+m[1], MONTHS[m[2].toLowerCase()], +m[3]) : null);
  return out.sort((a, b) => a.index - b.index);
}

const around = (text, i, before = 120, after = 60) => text.slice(Math.max(0, i - before), i + after);
const snippet = (text, i, len = 90) => text.slice(Math.max(0, i - 45), i + len).replace(/\s+/g, ' ').trim();

function amountCandidates(text) {
  const out = [];
  const re = /(\d{1,3}(?:[  .,]\d{3})+(?:[.,]\d{1,2})?|\d+(?:[.,]\d{1,2})?)\s*(?:\([^)]{0,120}\)\s*)?(EUR|Eur|eur|eurų|eurai|euro|eurus|€|USD|JAV dolerių|dolerių|\$|GBP|svarų|£|PLN|zlotų|CHF|frankų|SEK|NOK|DKK|CZK)(?![A-Za-z])|(EUR|€|USD|\$|GBP|£|PLN|CHF)\s*(\d{1,3}(?:[  .,]\d{3})+(?:[.,]\d{1,2})?|\d+(?:[.,]\d{1,2})?)/g;
  for (const m of text.matchAll(re)) {
    const amount = parseAmount(m[1] || m[4]);
    if (!amount || Number(amount) <= 0) continue;
    const ctx = around(text, m.index, 160, 40).toLowerCase();
    let score = 0;
    if (/paskolos\s+(suma|dydis)|paskolą|paskolos\s+gavėjui|loan amount|principal|amount of the loan/.test(ctx)) score += 4;
    if (/suteikia|perduoda|išmoka|paskolina|lend/.test(ctx)) score += 2;
    if (/paskol|loan/.test(ctx)) score += 1;
    if (/palūkan|interest/.test(ctx)) score -= 2;
    if (/bauda|delspinig|netesyb|komisin|mokest|penalty|fee/.test(ctx)) score -= 4;
    out.push({index: m.index, amount, currency: CCY[(m[2] || m[3] || 'eur').toLowerCase()] || 'EUR', score});
  }
  return out;
}

function rateCandidates(text) {
  const out = [];
  // "15 %", "15 proc.", "15 (penkiolika) procentų", "15 % (penkiolika procentų)".
  for (const m of text.matchAll(/(\d{1,2}(?:[.,]\d{1,4})?)\s*(?:\([^)]{0,40}\)\s*)?(?:%|proc\.?|procent[a-ząčęėįšųūž]*)(?:\s*\([^)]{0,80}\))?/gi)) {
    let rate = m[1].replace(',', '.');
    if (!(Number(rate) >= 0 && Number(rate) < 100)) continue;
    // The sentence the rate stands in (a penalty clause in the next sentence must not count against it).
    const before = text.slice(Math.max(0, m.index - 160), m.index), after = text.slice(m.index, Math.min(text.length, m.index + m[0].length + 100));
    // Sentence ends: ". " before a capital letter, not after an abbreviation ("6 mėn. EURIBOR", "Nr. 5").
    const ABBR = /(?:\bmėn|\bproc|\bnr|\bm|\bd|\bstr|\bp|\bval|\btūkst|\bpvz|\bkt|\bt\.y)$/i;
    const endsIn = (str) => [...str.matchAll(/[.;!?]\s+(?=[A-ZĄČĘĖĮŠŲŪŽ])/g)].filter((e) => !(str[e.index] === '.' && ABBR.test(str.slice(0, e.index))));
    const ends = endsIn(before), b = ends.length ? ends[ends.length - 1].index + 1 : 0;
    const rest = after.slice(m[0].length), restEnds = endsIn(rest), a = restEnds.length ? restEnds[0].index : -1;
    const ctx = (before.slice(b) + (a >= 0 ? after.slice(0, m[0].length + a) : after)).toLowerCase();
    const tail = after.slice(m[0].length, m[0].length + 40).toLowerCase();
    // A rate per day or per month is converted to an annual one.
    const per = /^\s*(?:palūkanų\s+)?(?:per\s+dien|už\s+kiekvien[aą]\s+dien|dienos|kasdien)/.test(tail) ? 'day' : /^\s*(?:palūkanų\s+)?(?:per\s+mėn|kas\s*mėn|mėnesin)/.test(tail) ? 'month' : null;
    if (per) rate = String(Math.round(Number(rate) * (per === 'day' ? 365 : 12) * 10000) / 10000);
    let score = 0;
    if (/palūkan|interest/.test(ctx)) score += 3;
    if (/metin|per metus|annual|per annum|p\.a\./.test(ctx) && !per) score += 2;
    if (/metin|per metus|annual|per annum|p\.a\./.test(ctx) && per) score += 0; // an explicit annual rate in the same text wins
    if (/delspinig|bauda|netesyb|pradelst|vėluo|\bdefault\b|penalt|\blate (?:payment|interest)/.test(ctx)) score -= 6;
    if (/pvm|vat|gpm/.test(ctx)) score -= 4;
    const variable = /euribor|vilibor|kintam/.test(ctx);
    out.push({index: m.index, rate, score, variable, per, raw: m[1], current: /šiuo metu|dabartin|šiandien/.test(ctx) && !/euribor|vilibor/.test(ctx), base: (ctx.match(/(\d+)\s*(?:mėn\w*\.?|m\b|month)\w*\s*euribor|euribor\s*(\d+)\s*(?:mėn|m)/) || [])[0] || (variable ? 'EURIBOR' : null)});
  }
  return out;
}

const L = 'a-ząčęėįšųūž';
const PAYOUT = '(?:išmokėjimo|gavimo|pervedimo|suteikimo|įskaitymo|išdavimo)';
const REPAY = '(?:grąžinimo|sugrąžinimo|padengimo)';
const NOT_COUNTED = '(?:neįskaitytinai|neįskaitant|neimtinai|neįskaičiuojam|neįskaitom|neįtraukiam|neskaičiuojam)';
// Between the day and its qualifier: a few words of the same clause, never the other end of the period ("… iki grąžinimo dienos").
const GAP = '(?:(?!\\biki\\b|\\bnuo\\b|grąžin|išmok)[^.;]){0,40}?';
const COUNTED = `(?:^|[^${L}])(?:imtinai|įskaitytinai|įskaitant|įskaičiuojam|įskaitom|įtraukiam)`;
const DAY_RULES = {
  firstOut: [new RegExp(`nuo\\s+(?:kitos|sekančios|po\\s+to\\s+einančios)\\s+(?:kalendorinės\\s+|darbo\\s+)?dienos[^.;]{0,20}(?:po|nuo)[^.;]{0,60}(?:išmok|gavim|gavo|perved|suteik|įskait|išdav)`), new RegExp(`${PAYOUT}\\s+dien[aąos]+${GAP}${NOT_COUNTED}`),
    /from\s+(?:\(but\s+excluding\)\s+)?the\s+day\s+(?:following|after)/, /excluding\s+the\s+(?:date|day)\s+of\s+(?:the\s+)?(?:disbursement|drawdown|receipt|advance)/],
  firstIn: [new RegExp(`${PAYOUT}\\s+dien[aąos]+${GAP}${COUNTED.replace('(?:^|', '(?:')}`), /(?:from\s+and\s+)?including\s+the\s+(?:date|day)\s+of\s+(?:the\s+)?(?:disbursement|drawdown|receipt|advance)/],
  lastOut: [new RegExp(`${REPAY}\\s+dien[aąos]+${GAP}${NOT_COUNTED}`), /už\s+(?:paskolos\s+)?grąžinimo\s+dieną\s+palūkanos\s+ne(?:skaičiuojam|mokam)/, /iki\s+dienos,?\s+einančios\s+prieš[^.;]{0,40}grąžin/,
    /(?:but\s+)?excluding\s+the\s+(?:date|day)\s+of\s+(?:the\s+)?(?:repayment|payment|return)/, /to\s+but\s+excluding/],
  lastIn: [new RegExp(`${REPAY}\\s+dien[aąos]+${GAP}${COUNTED.replace('(?:^|', '(?:')}`), /including\s+the\s+(?:date|day)\s+of\s+(?:the\s+)?(?:repayment|payment|return)/, /to\s+and\s+including/],
};
const FREQ = [
  ['monthly', /kas\s*mėn|kiekvien[ąo]\s+(?:kalendorin[įi]\s+)?mėn|mėnesin|monthly|each\s+month|every\s+month/],
  ['quarterly', /kas\s+ketvirt|kiekvien[ąo]\s+(?:kalendorin[įi]\s+)?ketvirt|ketvirtin|quarterly|each\s+quarter/],
  ['yearly', /kart[ąa]\s+per\s+metus|kasmet|kiekvienais\s+metais|kas\s+metus|annually|yearly|each\s+year/],
  ['maturity', /kartu\s+su\s+(?:visa\s+)?paskol|grąžin(?:ant|damas|dama)\s+paskol|paskolos\s+(?:sumos\s+)?grąžinimo\s+(?:dien|metu|termin)|termino\s+pabaigoje|vienu\s+mokėjimu|together\s+with\s+the\s+(?:loan|principal)|at\s+maturity|on\s+the\s+(?:repayment|maturity)\s+date/],
];
export const PAYMENT_TEXT = {monthly: 'kas mėnesį', quarterly: 'kas ketvirtį', yearly: 'kartą per metus', maturity: 'kartu su paskolos grąžinimu'};

/** How the agreement counts days and when interest is paid: {includeFirstDay, includeLastDay, interestPayment} with the text each was read from. */
function dayRules(t, lower) {
  const fields = {}, evidence = {};
  const hit = (list) => { for (const re of list) { const m = re.exec(lower); if (m) return m.index; } return -1; };
  const flag = (key, outList, inList) => {
    const out = hit(outList), inn = out < 0 ? hit(inList) : -1;
    if (out >= 0) { fields[key] = false; evidence[key] = snippet(t, out, 120); }
    else if (inn >= 0) { fields[key] = true; evidence[key] = snippet(t, inn, 120); }
  };
  flag('includeFirstDay', DAY_RULES.firstOut, DAY_RULES.firstIn);
  flag('includeLastDay', DAY_RULES.lastOut, DAY_RULES.lastIn);
  // "Palūkanos mokamos kas mėnesį, iki kito mėnesio 10 d." – the sentence about paying interest, not about penalties.
  for (const m of lower.matchAll(new RegExp(`(?:palūkan[${L}]*[^.;]{0,60}(?:mokam|sumokam|sumoka|moka\\s|mokėti|mokėtin)|interest[^.;]{0,60}(?:is|shall\\s+be|are)\\s+(?:paid|payable))`, 'g'))) {
    const win = lower.slice(m.index, m.index + 260);
    if (/delspinig|netesyb|bauda|penalt|default/.test(lower.slice(Math.max(0, m.index - 60), m.index + 80))) continue;
    const f = FREQ.find(([, re]) => re.test(win));
    if (!f) continue;
    const day = f[0] === 'maturity' ? null : (win.match(/iki\s+(?:kiekvieno\s+|kito\s+|einamojo\s+|sekančio\s+|ateinančio\s+)?(?:kalendorinio\s+)?(?:mėnesio\s+|ketvirčio\s+|metų\s+)?(?:pirmo\s+mėnesio\s+)?(\d{1,2})\s*(?:\([^)]{0,30}\)\s*)?(?:d\.|dienos)|(?:by|on)\s+the\s+(\d{1,2})(?:st|nd|rd|th)/) || []).slice(1).find(Boolean);
    fields.interestPayment = {frequency: f[0], day: day && +day >= 1 && +day <= 31 ? +day : null};
    evidence.interestPayment = snippet(t, m.index, 170);
    break;
  }
  return {fields, evidence};
}

const ORG = /(UAB|AB|MB|IĮ|VšĮ|ŽŪB|KB)\s*[„"“]?([^"”“\n,;]{2,80})[”"“]?/;

/**
 * text – plain text of the agreement; company – {name, company_code} of this company.
 * Returns {fields, evidence, warnings}; fields hold null where nothing reliable was found.
 */
export function parseLoanContract(text, company = {}) {
  const t = String(text || '').replace(/ /g, ' ').replace(/[ \t]+/g, ' ');
  const fields = {}, evidence = {}, warnings = [];

  const amounts = amountCandidates(t).filter((a) => a.score > 0).sort((a, b) => b.score - a.score || a.index - b.index);
  if (amounts[0]) { fields.principal = amounts[0].amount; fields.currency = amounts[0].currency; evidence.principal = snippet(t, amounts[0].index); evidence.currency = evidence.principal; }

  const rates = rateCandidates(t).filter((r) => r.score >= 3).sort((a, b) => b.score - a.score || a.index - b.index);
  if (rates[0]) {
    fields.rate = rates[0].rate; evidence.rate = snippet(t, rates[0].index);
    if (rates[0].per) warnings.push(`Sutartyje nurodyta ${rates[0].raw.replace('.', ',')} % per ${rates[0].per === 'day' ? 'dieną' : 'mėnesį'} – perskaičiuota į metinę normą ${rates[0].rate.replace('.', ',')} %. Patikrinkite.`);
    if (rates[0].variable && rates[0].current) { fields.rateVariable = true; warnings.push(`Palūkanos kintamos – įrašyta dabartinė norma ${rates[0].rate} %; jos pokyčius įrašykite kaip „Palūkanų normos pakeitimą“.`); }
    else if (rates[0].variable) { fields.rateVariable = true; warnings.push(`Palūkanos kintamos (${rates[0].base || 'EURIBOR'} + ${rates[0].rate} %). Įrašyta tik marža – pridėkite bazinę normą ir jos pokyčius.`); }
    const other = rates.find((r) => r.rate !== rates[0].rate && r.score >= rates[0].score - 1);
    if (other) warnings.push(`Sutartyje rasta ir kita palūkanų norma (${other.rate.replace('.', ',')} %${other.per ? ` – ${other.raw.replace('.', ',')} % per ${other.per === 'day' ? 'dieną' : 'mėnesį'}` : ''}) – patikrinkite${Number(rates[0].rate) === 0 || Number(other.rate) === 0 ? '; vėlesnę normą įrašykite kaip „Palūkanų normos pakeitimą“ nuo jos datos' : ''}.`);
  }
  const lower = t.toLowerCase();
  const basisAt = lower.search(/30e?\s*\/\s*360|36[056]\s*(?:dien|days|kalendor)|365\s*(?:arba|ar)\s*366|faktin[a-ząčęėįšųūž]*\s+(?:metų\s+)?dien|actual\s*\/\s*36[05]|act\s*\/\s*(?:36[05]|act)/);
  if (basisAt >= 0) {
    const s = lower.slice(Math.max(0, basisAt - 40), basisAt + 120);
    fields.basis = /30e?\s*\/\s*360/.test(s) ? '30e360' : /365\s*(?:arba|ar|\/|–|-)\s*366|366\s*(?:arba|ar|\/|–|-)\s*365|faktin[a-ząčęėįšųūž]*\s+metų\s+dien|act\s*\/\s*act/.test(s) ? 'actact' : /360/.test(s) ? 'act360' : /365/.test(s) ? 'act365' : 'actact';
    evidence.basis = snippet(t, basisAt);
  } else warnings.push('Dienų skaičiavimo bazė sutartyje nenurodyta – taikoma faktinės dienos / faktinės metų dienos (365 arba 366), įskaitant grąžinimo dieną.');

  const dates = findDates(t);
  const dated = dates.map((d) => ({...d, ctx: around(lower, d.index, 100, 20)}));
  // The signing date: "sudaryta / pasirašyta …", or a plain "data" that is not a repayment or payout date.
  const signed = dated.find((d) => /sudaryt|pasiraš|dated|made on/.test(d.ctx)) || dated.find((d) => /\bdata\b/.test(d.ctx.slice(-40)) && !/grąžin|terminas|išmok|mokėjim/.test(d.ctx.slice(-40)))
    || dated.find((d) => d.index < 500 && !/grąžin|terminas|išmok/.test(d.ctx.slice(-40)));
  if (signed) { fields.contractDate = signed.date; evidence.contractDate = snippet(t, signed.index); }
  const due = dated.filter((d) => d !== signed && /grąžin|terminas|termino|iki|not later|repay|maturity/.test(d.ctx) && !/išmok|pervest|disburs/.test(d.ctx.slice(-60)));
  if (due.length) { const d = due.sort((a, b) => (a.date < b.date ? 1 : -1))[0]; fields.maturityDate = d.date; evidence.maturityDate = snippet(t, d.index); }
  const paid = dated.find((d) => d !== signed && /išmok|pervest|disburs|perves/.test(d.ctx.slice(-80)));
  if (paid) { fields.plannedDisbursement = paid.date; evidence.plannedDisbursement = snippet(t, paid.index); }

  // Which days count, the day interest starts on, and when interest is paid.
  const rules = dayRules(t, lower);
  Object.assign(fields, rules.fields); Object.assign(evidence, rules.evidence);
  const starts = dated.find((d) => /(?:palūkan[^.;]{0,100}skaičiuo[^.;]{0,60}\bnuo|interest[^.;]{0,80}(?:accrue|calculated|charged)[^.;]{0,40}\b(?:from|as\s+of))\s*$/.test(lower.slice(Math.max(0, d.index - 180), d.index)));
  if (starts) { fields.interestFrom = starts.date; evidence.interestFrom = snippet(t, starts.index, 60); }
  if (fields.includeFirstDay === false) warnings.push('Sutartyje pinigų išmokėjimo diena į palūkanas neįskaičiuojama (palūkanos skaičiuojamos nuo kitos dienos). Paskolos kortelė išmokėjimo dieną įskaičiuoja – pinigų gavimo įvykį įrašykite viena diena vėlesne data.');
  if (/palūkan[^.;]{0,100}skaičiuo[^.;]{0,60}nuo\s+(?:šios\s+)?sutarties\s+(?:pasirašymo|sudarymo|įsigaliojimo)/.test(lower)) warnings.push('Sutartyje palūkanos skaičiuojamos nuo sutarties pasirašymo dienos – kol pinigai negauti, nėra nuo ko skaičiuoti, todėl skaičiuojama nuo pinigų gavimo.');

  const no = t.match(/(?:sutart\w*|agreement)[^\n]{0,30}?\b(?:Nr|No)\.?\s*([A-Z0-9][A-Z0-9\-\/._]{0,30})/i) || t.slice(0, 600).match(/\b(?:Nr|No)\.\s*([A-Z0-9][A-Z0-9\-\/._]{0,30})/i);
  if (no) { fields.contractNo = no[1].replace(/[.,]$/, ''); evidence.contractNo = snippet(t, no.index); }

  // Parties: who lends and who borrows. Lithuanian agreements name the party first and the role after it
  // ("UAB „X“, kodas …, toliau – Paskolos gavėjas"); others use "Paskolos gavėjas: UAB „X“". This company's
  // name or code decides the direction.
  const orgs = [...t.matchAll(new RegExp(ORG.source, 'g'))].map((m) => {
    const tail = t.slice(m.index, m.index + 200), cc = tail.match(/\b(\d{9})\b/);
    return {index: m.index, name: `${m[1]} „${m[2].trim()}“`, plain: m[2].trim().toLowerCase(), code: cc ? cc[1] : null};
  });
  const party = (labelRe) => {
    const m = labelRe.exec(t);
    if (!m) return null;
    const after = orgs.find((o) => o.index > m.index && o.index - (m.index + m[0].length) <= 12 && /^\s*[:–-]/.test(t.slice(m.index + m[0].length)));
    if (after) return {...after, at: m.index};
    const before = orgs.filter((o) => o.index < m.index && m.index - o.index <= 300).pop();
    return before ? {...before, at: m.index} : null;
  };
  const lender = party(/paskolos\s+(?:davėj|teikėj)[a-ząčęėįšųūž]*|paskolintoj[a-ząčęėįšųūž]*|\blender\b|kreditori[a-ząčęėįšųūž]*/i);
  const borrower = party(/paskolos\s+gavėj[a-ząčęėįšųūž]*|\bborrower\b|skolinink[a-ząčęėįšųūž]*/i);
  // Both parties as written, whoever is asking (the public calculator has no company of its own).
  if (lender) { fields.lender = {name: lender.name, code: lender.code}; evidence.lender = snippet(t, lender.at); }
  if (borrower) { fields.borrower = {name: borrower.name, code: borrower.code}; evidence.borrower = snippet(t, borrower.at); }
  const code = String(company.company_code || '').trim(), name = String(company.name || '').replace(/^(UAB|AB|MB)\s*/i, '').replace(/[„“"”]/g, '').trim().toLowerCase();
  const ours = (p) => !!p && ((code && p.code === code) || (name.length > 2 && p.plain.replace(/[„“"”]/g, '') === name));
  const take = (dir, mine, other) => { fields.direction = dir; fields.counterpartyName = other?.name || null; fields.counterpartyCode = other?.code || null; evidence.direction = snippet(t, mine.at); };
  if (ours(borrower) && !ours(lender)) take('received', borrower, lender);
  else if (ours(lender) && !ours(borrower)) take('granted', lender, borrower);
  else warnings.push('Nepavyko nustatyti, ar įmonė paskolą gavo, ar suteikė – pasirinkite.');

  if (!fields.principal) warnings.push('Paskolos suma nerasta – įrašykite.');
  if (!fields.rate) warnings.push('Palūkanų norma nerasta – įrašykite.');
  warnings.push('Palūkanos skaičiuojamos nuo pinigų gavimo dienos – ją nurodykite arba pasirinkite banko operaciją.');
  return {fields, evidence, warnings};
}
