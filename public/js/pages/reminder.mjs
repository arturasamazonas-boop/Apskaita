// Priminimas skolininkui: the customers who are late, and for the chosen one – the overdue invoices with late-payment
// interest, the text of a letter to copy and a PDF. The program sends nothing by itself.
import {h, clear, get, pageHeader, section, guard, input, field, table, money, eur, date, today, apiUrl, toast, tip} from '../core.mjs';

export async function render(main) {
  const params = new URLSearchParams(location.hash.split('?')[1] || '');
  let chosen = params.get('counterparty') || '';
  const remembered = (() => { try { return localStorage.getItem('delspinigiai') || ''; } catch { return ''; } })();
  const asOf = input({type: 'date', value: params.get('asOf') || today()});
  const rate = input({value: (params.get('rate') || remembered || '0,02'), inputmode: 'decimal', style: {maxWidth: '7rem'}});
  const payBy = input({type: 'date', value: ''});
  const list = h('div'), out = h('div');
  const q = () => new URLSearchParams({counterparty: chosen, asOf: asOf.value, rate: rate.value.replace(',', '.'), ...(payBy.value ? {payBy: payBy.value} : {})});

  const show = async () => {
    if (!chosen) { clear(out); return; }
    try { localStorage.setItem('delspinigiai', rate.value); } catch { /* private mode */ }
    const r = await get(`/api/debt-reminder?${q()}`);
    history.replaceState(null, '', `#/priminimas?${new URLSearchParams({counterparty: chosen, asOf: asOf.value})}`);
    if (!r.lines.length) { clear(out, section(r.counterparty.name, h('p', {class: 'issue issue-ok'}, `${r.asOf} dienai pradelstų sąskaitų nėra.`))); return; }
    const text = h('textarea', {rows: 12, readonly: true, id: 'reminder-text'}, r.text);
    clear(out, section(`${r.counterparty.name} – ${r.asOf}`,
      h('div', {class: 'cards'}, [['Skola', r.debt], ['Delspinigiai', r.interest], ['Iš viso', r.total]].map(([t, v]) => h('div', {class: 'card stat'}, h('div', {class: 'stat-title'}, t), h('div', {class: 'stat-value'}, eur(v))))),
      table([{label: 'Sąskaita', key: 'number'}, {label: 'Data', render: (l) => date(l.issue_date)}, {label: 'Terminas', render: (l) => date(l.due_date)}, {label: 'Suma', num: true, render: (l) => money(l.gross)},
        {label: 'Liko apmokėti', num: true, render: (l) => money(l.outstanding)}, {label: 'Vėluoja, d.', num: true, key: 'daysLate'}, {label: 'Delspinigiai', num: true, render: (l) => money(l.interest)}], r.lines),
      h('div', {class: 'actions'},
        h('a', {class: 'btn btn-primary', href: apiUrl(`/api/debt-reminder?${q()}&format=pdf`)}, '⇩ Atsisiųsti PDF'),
        h('button', {type: 'button', class: 'btn', onclick: () => guard(async () => { await navigator.clipboard.writeText(text.value); toast('Laiško tekstas nukopijuotas.', 'ok'); })}, 'Kopijuoti laiško tekstą'),
        r.counterparty.email ? h('a', {class: 'btn', href: `mailto:${encodeURIComponent(r.counterparty.email)}?subject=${encodeURIComponent(r.subject)}&body=${encodeURIComponent(r.text)}`}, 'Atidaryti savo pašto programoje') : null),
      field('Laiško tekstas', text, 'Programa laiško pati nesiunčia – nukopijuokite tekstą arba atidarykite jį savo pašto programoje ir prisekite PDF.')));
  };
  const load = async () => {
    const d = await get(`/api/debt-reminder?asOf=${asOf.value}`);
    clear(list, d.items.length ? table([
      {label: 'Pirkėjas', render: (c) => h('button', {type: 'button', class: 'link-btn', 'aria-pressed': String(String(c.id) === String(chosen)), onclick: () => { chosen = String(c.id); guard(show); }}, c.name)},
      {label: 'Pradelstų sąskaitų', num: true, key: 'invoices'}, {label: 'Skola', num: true, render: (c) => money(c.debt)}, {label: 'Ilgiausiai vėluoja, d.', num: true, key: 'maxDays'}], d.items)
      : h('p', {class: 'issue issue-ok'}, `${d.asOf} dienai pradelstų pirkėjų sąskaitų nėra.`));
    await show();
  };
  [asOf, payBy].forEach((x) => x.addEventListener('change', () => guard(load)));
  rate.addEventListener('change', () => guard(show));
  clear(main, pageHeader('Priminimas skolininkui'),
    section(null, h('div', {class: 'form-grid'}, field('Datai', asOf), field('Delspinigiai, % už dieną', rate, 'Sutartyje numatytas dydis; 0 – delspinigių nerodyti. Skaičiuojama nuo neapmokėto likučio už kiekvieną pavėluotą dieną.'), field('Apmokėti iki', payBy)),
      tip('Pasirinkite pirkėją iš sąrašo – pamatysite pradelstas sąskaitas, delspinigius ir paruoštą laiško tekstą.')),
    section('Pirkėjai, kurie vėluoja', list), out);
  await load();
}
