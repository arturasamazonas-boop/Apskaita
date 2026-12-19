// Ataskaitos: financial statements from the ledger, registers, aging, sales, drill-down, CSV/XLSX export, i.SAF, journal.
import {isafView} from '../lib/isaf-view.mjs';
import {h, clear, get, post, put, del, confirmDialog, api, pageHeader, section, table, money, date, dateTime, guard, select, input, field, can, modal, toast, yearStart, monthStart, today, debounce, promptDialog} from '../core.mjs';

const REPORTS = [
  ['pelnas', 'profit-loss', 'Pelnas (nuostoliai) pagal sąskaitas', 'period'], ['balansas', 'balance-sheet', 'Balansas pagal sąskaitas', 'asOf'], ['bandomasis', 'trial-balance', 'Bandomasis balansas', 'period'],
  ['knyga', 'ledger', 'Didžioji knyga', 'ledger'], ['pvm-pardavimai', 'vat-sales', 'Pardavimų PVM registras', 'period'], ['pvm-pirkimai', 'vat-purchases', 'Pirkimų PVM registras', 'period'],
  ['gautinos', 'receivables', 'Pirkėjų skolos', 'asOf'], ['moketinos', 'payables', 'Skolos tiekėjams', 'asOf'], ['pardavimai', 'sales', 'Pardavimai', 'sales'],
  ['operaciniai', 'sales-operational', 'Užsakymų rodikliai (operaciniai)', 'period'], ['pirkimai', 'purchases', 'Pirkimai ir sąnaudos', 'purchases'], ['mokejimai', 'payments', 'Mokėjimų suvestinė', 'period'], ['pvm-deklaracija', 'vat-return', 'PVM deklaracijos FR0600 duomenys', 'period'], ['fr0564', 'fr0564', 'FR0564 duomenys (prekių tiekimas ES PVM mokėtojams)', 'period'],
];
const EXTRA = [['isaf', 'i.SAF eksportas'], ['zurnalas', 'Žurnalas ir rankiniai įrašai'], ['savikaina', 'Savikaina (COGS)']];

export async function render(main, rest, state) {
  const key = rest[0] || 'pelnas';
  // Reports are chosen from the top menu (Ataskaitos / Finansai / Likučiai); no side menu.
  const title = [...REPORTS.map(([k, , t]) => [k, t]), ...EXTRA].find(([k]) => k === key)?.[1] || REPORTS[0][2];
  const body = h('div', {class: 'report-body'});
  clear(main, pageHeader(title), body);
  if (key === 'isaf') return isaf(body, state);
  if (key === 'zurnalas') return journal(body, state, rest[1]);
  if (key === 'savikaina') return cogs(body, state);
  const def = REPORTS.find(([k]) => k === key) || REPORTS[0];
  return reportView(body, def, rest, state);
}

async function reportView(body, [key, name, title, mode], rest, state) {
  const params = new URLSearchParams(location.hash.split('?')[1] || '');
  const f = {from: input({type: 'date', value: params.get('from') || yearStart()}), to: input({type: 'date', value: params.get('to') || today()}), asOf: input({type: 'date', value: params.get('asOf') || today()}),
    account: input({value: params.has('account') ? params.get('account') : rest[1] || '', placeholder: 'visos; arba pradžia, pvz. 27', list: 'ledger-accounts', inputmode: 'numeric', autocomplete: 'off'}), groupBy: select(mode === 'purchases' ? [['account', 'Pagal sąskaitą'], ['supplier', 'Pagal tiekėją']] : [['month', 'Pagal mėnesį'], ['store', 'Pagal parduotuvę'], ['customer', 'Pagal pirkėją'], ['product', 'Pagal prekę']], params.get('groupBy') || (mode === 'purchases' ? 'account' : 'month'))};
  const inputs = mode === 'asOf' ? [field('Dienai', f.asOf)] : [field('Nuo', f.from), field('Iki', f.to), mode === 'ledger' ? field('Sąskaita', f.account) : null, ['sales', 'purchases'].includes(mode) ? field('Grupuoti', f.groupBy) : null];
  const out = h('div');
  let loadSeq = 0, ledgerLimit = 500; // the ledger shows 500 lines at a time ("Rodyti daugiau"); exports have everything
  const qs = () => new URLSearchParams(mode === 'asOf' ? {asOf: f.asOf.value} : {from: f.from.value, to: f.to.value, ...(mode === 'ledger' && {account: f.account.value}), ...(['sales', 'purchases'].includes(mode) && {groupBy: f.groupBy.value})});
  const load = async () => {
    // Keep the period in the address, so Back, bookmarks and shared links show the same report.
    history.replaceState(null, '', `${location.hash.split('?')[0]}?${qs()}`);
    const my = ++loadSeq;
    const r = await get(`/api/reports/${name}?${qs()}${mode === 'ledger' ? `&limit=${ledgerLimit}` : ''}`);
    if (my !== loadSeq) return; // a newer filter was typed meanwhile
    if (r.matchedAccounts) clear(accList, r.matchedAccounts.map((a) => h('option', {value: a.code}, `${a.code} ${a.name}`)));
    const drill = r.drill;
    const cols = r.columns.map(([k, label, type]) => ({label, num: type === 'money', render: (row) => {
      const v = row[k];
      if (drill && k === drill.column && v) {
        // A balance "as of" a date opens the account card for that year up to that date (opening balance included).
        if (drill.to === 'ledger') return h('a', {href: mode === 'asOf' ? `#/ataskaitos/knyga/${v}?from=${f.asOf.value.slice(0, 4)}-01-01&to=${f.asOf.value}` : `#/ataskaitos/knyga/${v}?from=${f.from.value}&to=${f.to.value}`}, v);
        if (drill.to === 'entry') return h('button', {class: 'link', onclick: () => entryModal(v, {state, onChange: () => guard(load)})}, `#${v}`);
      }
      if (k === 'description' && row.document_id) return h('a', {href: `#/dokumentai/${row.document_id}`}, v);
      return type === 'money' ? money(v) : type === 'date' ? date(v) : v ?? '';
    }}));
    const onRow = drill?.to === 'invoice' ? (row) => { location.hash = `#/${['vat-sales', 'receivables', 'sales'].includes(name) ? 'pardavimai' : 'pirkimai'}/s/${row.id}`; } : null;
    clear(out, h('p', {class: 'definition'}, r.definition),
      r.incomplete ? h('div', {class: 'banner banner-warn', role: 'alert'}, r.incomplete.reason) : null,
      r.reconciliation ? h('p', {class: r.reconciliation.ok ? 'banner' : 'banner banner-warn'}, r.reconciliation.ok ? `✓ Sutikrinta su didžiąja knyga (${money(r.reconciliation.ledger)}). ` : `✗ Nesutampa su didžiąja knyga: registre ${money(r.reconciliation.register)}, knygoje ${money(r.reconciliation.ledger)}. `, r.reconciliation.note) : null,
      r.balanced === false ? h('div', {class: 'banner banner-warn'}, 'Dėmesio: ataskaita nesubalansuota.') : null,
      r.opening !== undefined ? h('p', null, `Pradinis likutis: ${money(r.opening)}`) : null,
      table(cols, r.rows, {onRow}),
      mode === 'ledger' && r.hasMore ? h('div', {class: 'actions'}, h('span', {class: 'hint'}, `Rodoma ${r.rows.length} eilučių. `), h('button', {class: 'btn btn-small', onclick: () => { ledgerLimit = Math.min(ledgerLimit + 5000, 200000); guard(load); }}, 'Rodyti daugiau')) : null,
      r.totals ? h('div', {class: 'totals'}, Object.entries(r.totals).filter(([, v]) => typeof v !== 'object').map(([k, v]) => h('div', null, h('span', null, {debit: 'Debetas', credit: 'Kreditas', closing: 'Galutinis', revenue: 'Pajamos', expenses: 'Sąnaudos', result: 'Rezultatas', assets: 'Turtas', liabilities: 'Įsipareigojimai', equity: 'Nuosavybė', check: 'Skirtumas', vat: 'PVM', net: 'Be PVM', outstanding: 'Likutis'}[k] || k), h('strong', null, money(v))))) : null);
  };
  const exportBtn = (fmt) => h('button', {class: 'btn btn-small', onclick: () => guard(async () => {
    const res = await api('GET', `/api/reports/${name}?${qs()}&format=${fmt}`, undefined, {raw: true});
    if (!res.ok) throw new Error((await res.json().catch(() => ({}))).error || 'Eksportas nepavyko.');
    const blob = await res.blob(); const a = h('a', {href: URL.createObjectURL(blob), download: `${name}.${fmt}`}); document.body.append(a); a.click(); a.remove();
  })}, fmt.toUpperCase());
  // Ledger: the account box filters while typing (by the start of the account code); empty shows every operation.
  const accList = h('datalist', {id: 'ledger-accounts'});
  if (mode === 'ledger') f.account.addEventListener('input', debounce(() => { ledgerLimit = 500; guard(load); }, 350));
  clear(body, h('div', {class: 'filters'}, inputs, accList, h('button', {class: 'btn btn-primary', onclick: () => { ledgerLimit = 500; guard(load); }}, 'Rodyti'), exportBtn('csv'), exportBtn('xlsx'),
    mode === 'ledger' && can(state?.user, 'approve') ? h('button', {class: 'btn', onclick: () => entryEditor(null, {onDone: () => guard(load)})}, '+ Naujas įrašas') : null),
  mode === 'ledger' ? h('p', {class: 'hint'}, 'Spustelėkite įrašo numerį – atsidarys operacija, kurią galima pataisyti arba ištrinti. Kas buvo iki pakeitimo, lieka audito žurnale.') : null, out);
  await load();
}

async function entryModal(id, {state = null, onChange = () => {}} = {}) {
  const e = await get(`/api/journal/${id}`);
  const manual = ['manual', 'opening', 'adjustment', 'cogs'].includes(e.source_type);
  const fixed = ['year_close', 'year_transfer'].includes(e.source_type) || e.reverses_entry_id;
  const mayChange = state && can(state.user, 'approve');
  const m = modal(`Įrašas #${e.id}`, h('div', null, h('p', null, `${date(e.entry_date)} · ${e.description} · šaltinis: ${e.source?.label || e.source_type}${e.via === 'ai_connector' ? ' · įvesta per AI jungtį' : ''}`, e.edited_at ? h('span', {class: 'badge badge-warn', title: `Pataisyta ${dateTime(e.edited_at)}`}, ' pataisytas') : null),
    e.source?.documentId ? h('a', {class: 'btn btn-small', href: `#/dokumentai/${e.source.documentId}`}, 'Šaltinio dokumentas') : null,
    e.source?.type === 'invoice' ? h('a', {class: 'btn btn-small', href: `#/${e.source.register === 'sales' ? 'pardavimai' : 'pirkimai'}/s/${e.source.id}`}, 'Sąskaita') : null,
    e.source?.type === 'bank_transaction' ? h('a', {class: 'btn btn-small', href: `#/bankas/tx/${e.source.id}`}, 'Banko operacija') : null,
    e.source?.type === 'payroll' ? h('a', {class: 'btn btn-small', href: e.source.href}, 'DU žiniaraštis') : null,
    ['depreciation', 'asset_disposal', 'cash_order', 'fx_revaluation'].includes(e.source?.type) ? h('a', {class: 'btn btn-small', href: e.source.href}, e.source.label) : null,
    table([{label: 'Sąskaita', render: (l) => `${l.account_code} ${l.account_name}`}, {label: 'Debetas', num: true, render: (l) => (Number(l.debit) ? money(l.debit) : '')}, {label: 'Kreditas', num: true, render: (l) => (Number(l.credit) ? money(l.credit) : '')}, {label: 'Aprašymas', key: 'description'}], e.lines),
    mayChange ? h('div', {class: 'actions'},
      !fixed ? h('button', {class: 'btn', onclick: () => { m.close(); entryEditor(e, {onDone: onChange}); }}, 'Taisyti') : null,
      manual || e.source_type === 'reversal' ? h('button', {class: 'btn btn-danger', onclick: async () => {
        if (!(await confirmDialog(`Ištrinti įrašą #${e.id}?`, 'Įrašas bus pašalintas iš didžiosios knygos (kartu su jo atšaukimo įrašu, jei toks yra). Jo turinys liks tik audito žurnale.', 'Ištrinti'))) return;
        if (await guard(() => del(`/api/journal/${e.id}`), 'Įrašas ištrintas.')) { m.close(); onChange(); }
      }}, 'Ištrinti') : h('span', {class: 'hint'}, 'Iš dokumento sukurtas įrašas trinamas ištrinant patį dokumentą.')) : null), {wide: true});
}

/** New manual entry (entry = null) or an existing entry changed in place. */
async function entryEditor(entry, {onDone = () => {}} = {}) {
  const accounts = await get('/api/accounts');
  const accOpts = [['', '—'], ...accounts.filter((a) => a.active).map((a) => [a.code, `${a.code} ${a.name}`])];
  const linked = entry && !['manual', 'opening', 'adjustment', 'cogs'].includes(entry.source_type);
  const dt = input({type: 'date', value: entry ? String(entry.entry_date).slice(0, 10) : today(), required: true, disabled: !!linked});
  const desc = input({value: entry?.description || '', required: true});
  const kind = select([['manual', 'Rankinis įrašas'], ['opening', 'Pradiniai likučiai'], ['adjustment', 'Koregavimas']], 'manual');
  const lines = [], box = h('tbody'), sums = h('p', {class: 'hint', 'aria-live': 'polite'});
  const num = (v) => Number(String(v || '0').replace(',', '.')) || 0;
  const total = () => {
    const d = lines.reduce((a, l) => a + num(l.debit.value), 0), c = lines.reduce((a, l) => a + num(l.credit.value), 0);
    sums.textContent = `Debetas ${money(d.toFixed(2))} · Kreditas ${money(c.toFixed(2))}${Math.abs(d - c) > 0.004 ? ` · skirtumas ${money((d - c).toFixed(2))}` : ' · sutampa'}`;
    sums.className = Math.abs(d - c) > 0.004 ? 'banner banner-warn' : 'hint';
  };
  const addLine = (l = {}) => {
    const row = {account: select(accOpts, l.account_code || ''), debit: input({inputmode: 'decimal', class: 'w-num', value: Number(l.debit) ? String(l.debit) : ''}), credit: input({inputmode: 'decimal', class: 'w-num', value: Number(l.credit) ? String(l.credit) : ''}), description: input({value: l.description || ''}), counterpartyId: l.counterparty_id || null};
    const tr = h('tr', null, h('td', null, row.account), h('td', null, row.debit), h('td', null, row.credit), h('td', null, row.description),
      h('td', null, h('button', {type: 'button', class: 'btn-icon', 'aria-label': 'Pašalinti eilutę', onclick: () => { lines.splice(lines.indexOf(row), 1); tr.remove(); total(); }}, '×')));
    row.debit.addEventListener('input', total); row.credit.addEventListener('input', total);
    lines.push(row); box.append(tr);
  };
  if (entry) for (const l of entry.lines) addLine(l); else { addLine(); addLine(); }
  total();
  const key = crypto.randomUUID();
  const m = modal(entry ? `Taisyti įrašą #${entry.id}` : 'Naujas didžiosios knygos įrašas', h('form', {onsubmit: async (ev) => {
    ev.preventDefault();
    const body = {date: dt.value, description: desc.value, lines: lines.filter((l) => l.account.value).map((l) => ({account: l.account.value, debit: l.debit.value, credit: l.credit.value, description: l.description.value, counterpartyId: l.counterpartyId}))};
    const r = entry
      ? await guard(() => put(`/api/journal/${entry.id}`, {...body, ...(linked && {date: undefined, confirmLinked: true})}), 'Įrašas pataisytas.')
      : await guard(() => post('/api/journal', {...body, kind: kind.value, idempotencyKey: key}), 'Įrašas užregistruotas.');
    if (r) { m.close(); onDone(); }
  }},
  linked ? h('div', {class: 'banner banner-warn', role: 'alert'}, 'Šis įrašas sukurtas iš dokumento. Čia keičiate tik didžiosios knygos įrašą (pvz. sąskaitą, į kurią užregistruota suma) – pats dokumentas, PVM registrai ir i.SAF nesikeičia. Sumas ir datą taisykite pačiame dokumente.') : null,
  h('div', {class: 'form-grid'}, field('Data', dt), field('Aprašymas', desc), entry ? null : field('Tipas', kind)),
  h('table', {class: 'grid'}, h('thead', null, h('tr', null, ['Sąskaita', 'Debetas', 'Kreditas', 'Pastaba', ''].map((t) => h('th', null, t)))), box),
  sums,
  h('div', {class: 'actions'}, h('button', {type: 'button', class: 'btn btn-small', onclick: () => addLine()}, '+ Eilutė'), h('button', {class: 'btn btn-primary'}, entry ? 'Išsaugoti pakeitimus' : 'Registruoti'))), {wide: true});
}

async function isaf(body, state) {
  const from = input({type: 'date', value: monthStart()}), to = input({type: 'date', value: today()});
  const type = select([['F', 'Pilnas (F)'], ['S', 'Išrašytos sąskaitos (S)'], ['P', 'Gautos sąskaitos (P)']], 'F');
  const out = h('div');
  const check = async () => {
    const r = await get(`/api/isaf/check?${new URLSearchParams({from: from.value, to: to.value, type: type.value, preview: '1'})}`);
    clear(out, h('p', {class: 'banner'}, r.note),
      h('p', null, `Pardavimai: ${r.summary.sales?.invoices ?? 0} sąsk., PVM ${money(r.summary.sales?.vat)}. Pirkimai: ${r.summary.purchase?.invoices ?? 0} sąsk., PVM ${money(r.summary.purchase?.vat)}.`),
      h('p', {class: r.xsd.valid ? 'banner' : 'banner banner-warn'}, r.xsd.valid ? '✓ Failas atitinka i.SAF 1.2 XSD schemą.' : r.xsd.valid === null ? r.xsd.messages[0] : `✗ XSD klaidos: ${r.xsd.messages.join(' ')}`),
      r.errors.length ? section('Blokuojančios klaidos', table([{label: 'Dokumentas', render: (e) => (e.invoiceId ? h('a', {href: `#/${e.register === 'sales' ? 'pardavimai' : 'pirkimai'}/s/${e.invoiceId}`}, e.label) : 'Įmonė')}, {label: 'Klaida', key: 'message'}], r.errors)) : null,
      r.warnings.length ? section('Įspėjimai', table([{label: 'Dokumentas', render: (e) => e.label || '—'}, {label: 'Pastaba', key: 'message'}], r.warnings)) : null,
      r.excluded.length ? section('Neįtraukta', table([{label: 'Dokumentas', key: 'label'}, {label: 'Priežastis', key: 'reason'}], r.excluded)) : null,
      r.exportable && can(state.user, 'approve') ? h('button', {class: 'btn btn-primary', onclick: () => guard(async () => {
        const res = await api('GET', `/api/isaf/download?${new URLSearchParams({from: from.value, to: to.value, type: type.value})}`, undefined, {raw: true});
        if (!res.ok) throw new Error((await res.json()).error);
        const blob = await res.blob(); const a = h('a', {href: URL.createObjectURL(blob), download: `isaf_${type.value}_${from.value}_${to.value}.xml`}); document.body.append(a); a.click(); a.remove();
        toast('Failas sugeneruotas ir išsaugotas dokumentuose. Pateikite jį VMI i.SAF sistemoje.', 'ok');
      })}, 'Atsisiųsti XML') : null,
      h('h2', {class: 'isaf-title'}, 'Registrų peržiūra – kaip duomenys bus matomi VMI i.SAF'),
      h('p', {class: 'hint'}, 'Rodoma tiesiai iš sugeneruoto XML failo: kiekviena eilutė – viena DocumentTotal (PVM kodas) dalis; laukai ir jų eiliškumas pagal i.SAF 1.2 specifikaciją.'),
      isafView(r.xml));
  };
  clear(body, h('h2', null, 'i.SAF (VMI) eksportas'), h('p', {class: 'hint'}, 'Formuojama pagal i.SAF 1.2 specifikaciją ir tikrinama pagal XSD. Eksportas nėra pateikimas – failą įkelkite į VMI i.SAF sistemą patys. Juridiniams asmenims – iki kito mėnesio 20 d.'),
    h('div', {class: 'filters'}, field('Nuo', from), field('Iki', to), field('Duomenys', type), h('button', {class: 'btn btn-primary', onclick: () => guard(check)}, 'Tikrinti')), out);
}

async function journal(body, state) {
  const accounts = await get('/api/accounts');
  const list = h('div');
  const load = async () => {
    const d = await get('/api/journal?limit=100');
    clear(list, table([{label: 'Data', render: (e) => date(e.entry_date)}, {label: '#', key: 'id'}, {label: 'Aprašymas', key: 'description'}, {label: 'Šaltinis', key: 'source_type'}, {label: 'Įvedė', render: (e) => (e.via === 'ai_connector' ? h('span', {class: 'badge badge-info', title: `Įrašą per AI jungtį padarė asistentas, veikęs naudotojo ${e.created_by_name || ''} vardu`}, 'AI jungtis') : e.created_by_name || '')}, {label: 'Suma', num: true, render: (e) => money(e.amount)},
      {label: 'Eilutės', render: (e) => (e.lines || []).map((l) => `${l.account} ${Number(l.debit) ? 'D ' + l.debit : 'K ' + l.credit}`).join('; ')}, {label: 'Atšauktas', render: (e) => (e.reversed_by ? `#${e.reversed_by}` : '')},
      {label: '', render: (e) => (can(state.user, 'approve') && ['manual', 'opening', 'cogs', 'adjustment', 'year_close', 'year_transfer'].includes(e.source_type) && !e.reversed_by ? h('button', {class: 'btn btn-small', onclick: () => reverseDialog(e)}, 'Atšaukti') : '')},
      {label: '', render: (e) => (can(state.user, 'approve') && ['manual', 'opening', 'adjustment'].includes(e.source_type) ? h('button', {class: 'btn btn-small', title: 'Užpildyti naujo įrašo formą šio įrašo eilutėmis', onclick: () => copyEntry(e)}, 'Kopijuoti') : '')}],
    d.items, {onRow: (e) => entryModal(e.id, {state, onChange: load})}));
  };
  // Reversal: dated on the original entry's date by default (never earlier), with a required reason.
  const reverseDialog = (e) => {
    const d = input({type: 'date', value: String(e.entry_date).slice(0, 10), min: String(e.entry_date).slice(0, 10)}), reason = input({required: true, minlength: 5, placeholder: 'Kodėl atšaukiama'});
    const m = modal(`Atšaukti įrašą #${e.id}`, h('form', {onsubmit: (ev) => guard(async () => {
      ev.preventDefault();
      await post(`/api/journal/${e.id}/reverse`, {date: d.value, reason: reason.value});
      m.close(); toast('Atšaukta atvirkštiniu įrašu.', 'ok'); load();
    })}, h('p', null, e.description), h('div', {class: 'form-grid'}, field('Atšaukimo data', d, 'Įprastai – ta pati, kaip įrašo'), field('Priežastis', reason)),
    h('div', {class: 'actions'}, h('button', {class: 'btn btn-primary'}, 'Atšaukti įrašą'))));
  };
  const lines = [];
  const linesBox = h('tbody');
  let entryKey = crypto.randomUUID(); // one key per filled-in form: a double click cannot post twice
  const copyEntry = (e) => {
    linesBox.replaceChildren(); lines.length = 0;
    for (const l of e.lines || []) { addLine(); const x = lines.at(-1); x.account.value = l.account; x.debit.value = Number(l.debit) ? String(l.debit) : ''; x.credit.value = Number(l.credit) ? String(l.credit) : ''; }
    addLine(); desc.value = e.description; kind.value = ['manual', 'opening', 'adjustment'].includes(e.source_type) ? e.source_type : 'manual'; entryKey = crypto.randomUUID();
    desc.scrollIntoView({behavior: 'smooth', block: 'center'}); desc.focus();
  };
  const accOpts = [['', '—'], ...accounts.filter((a) => a.active).map((a) => [a.code, `${a.code} ${a.name}`])];
  const addLine = () => { const l = {account: select(accOpts, ''), debit: input({inputmode: 'decimal', class: 'w-num'}), credit: input({inputmode: 'decimal', class: 'w-num'}), description: input()}; lines.push(l); linesBox.append(h('tr', null, h('td', null, l.account), h('td', null, l.debit), h('td', null, l.credit), h('td', null, l.description))); };
  addLine(); addLine();
  const dt = input({type: 'date', value: today()}), desc = input(), kind = select([['manual', 'Rankinis koregavimas'], ['opening', 'Pradiniai likučiai'], ['adjustment', 'Koregavimas']], 'manual');
  clear(body, h('h2', null, 'Žurnalas'),
    can(state.user, 'approve') ? section('Naujas rankinis įrašas', h('form', {onsubmit: async (e) => {
      e.preventDefault();
      const btn = e.submitter; if (btn) btn.disabled = true;
      const r = await guard(() => post('/api/journal', {date: dt.value, description: desc.value, kind: kind.value, idempotencyKey: entryKey, lines: lines.filter((l) => l.account.value).map((l) => ({account: l.account.value, debit: l.debit.value, credit: l.credit.value, description: l.description.value}))}), 'Įrašas užregistruotas.');
      if (btn) btn.disabled = false;
      if (r) { linesBox.replaceChildren(); lines.length = 0; addLine(); addLine(); desc.value = ''; entryKey = crypto.randomUUID(); load(); }
    }}, h('div', {class: 'form-grid'}, field('Data', dt), field('Aprašymas', desc), field('Tipas', kind)),
    h('table', {class: 'grid'}, h('thead', null, h('tr', null, ['Sąskaita', 'Debetas', 'Kreditas', 'Pastaba'].map((t) => h('th', null, t)))), linesBox),
    h('div', {class: 'actions'}, h('button', {type: 'button', class: 'btn btn-small', onclick: addLine}, '+ Eilutė'), h('button', {class: 'btn btn-primary'}, 'Registruoti')),
    h('p', {class: 'hint'}, 'Debetas turi būti lygus kreditui. Užregistruotą įrašą galima pataisyti ar ištrinti: spustelėkite jį sąraše.'))) : null,
    list);
  await load();
}

async function cogs(body, state) {
  const periods = await get('/api/cogs-periods');
  const month = input({type: 'month', value: today().slice(0, 7)}), amount = input({inputmode: 'decimal'}), note = input();
  const calcBox = h('div');
  let accounts = {debit: '6000', credit: '204'}, calcLines = null, calcFor = null;
  const calc = () => guard(async () => {
    const c = await get(`/api/cogs/proposal?period=${month.value}`);
    accounts = c.accounts; calcLines = c.lines; calcFor = {period: c.period, total: c.total};
    amount.value = c.total; note.value = 'apskaičiuota pagal svertinę vidutinę savikainą';
    clear(calcBox, section(`Apskaičiuota savikaina ${c.period}: ${money(c.total)} €`,
      c.posted ? h('p', {class: 'issue issue-warning'}, `Šio mėnesio savikaina jau užregistruota (įrašas #${c.posted}). Norėdami pakeisti, pirmiausia atšaukite tą įrašą žurnale.`) : null,
      h('ul', {class: 'issues'}, c.issues.map((i) => h('li', {class: `issue-${i.level}`}, i.message))),
      table([{label: 'Kodas', key: 'sku'}, {label: 'Prekė', key: 'name'}, {label: 'Parduota', num: true, render: (r) => `${Number(r.quantity)} ${r.unit || ''}`},
        {label: 'Vid. savikaina', num: true, render: (r) => (r.unitCost === null ? '—' : money(r.unitCost))}, {label: 'Šaltinis', render: (r) => ({average: 'pirkimų vidurkis', card: 'kortelės kaina', none: 'nežinoma'}[r.source])},
        {label: 'Savikaina', num: true, render: (r) => (r.amount === null ? '—' : money(r.amount))}], c.rows, {empty: 'Šį mėnesį parduotų prekių su kortelėmis nėra.'}),
      h('p', {class: 'hint'}, `${c.method} Įrašas: D ${c.accounts.debit} / K ${[...new Set(c.lines.filter((l) => l.credit).map((l) => l.account))].join(', ') || c.accounts.credit}, ${c.date}. Suma įrašyta į formą žemiau – peržiūrėkite ir registruokite.`),
      Number(c.total) === 0 && !c.posted && can(state.user, 'approve') ? h('button', {class: 'btn', onclick: () => guard(async () => {
        const note = await promptDialog(`Patvirtinti ${c.period} be savikainos`, 'Paaiškinimas (pvz., parduotų prekių savikaina jau sąnaudose)', {minLength: 5});
        if (!note) return;
        await post('/api/cogs/confirm', {period: c.period, note}); toast('Mėnuo patvirtintas – pelno ataskaita nebežymima kaip neišsami.', 'ok'); cogs(body, state);
      })}, 'Patvirtinti, kad papildomos savikainos nėra') : null));
  });
  clear(body, h('h2', null, 'Parduotų prekių savikaina'),
    h('p', {class: 'hint'}, 'Atsargos apskaitomos pirkimo metu (204), o savikaina registruojama atskirai. Ją galima apskaičiuoti automatiškai pagal prekių judėjimą arba įvesti ranka. Kol mėnesio savikaina neužregistruota, pelno ataskaita žymima kaip neišsami.'),
    table([{label: 'Mėnuo', key: 'period'}, {label: 'Įrašas', key: 'journal_entry_id'}, {label: 'Patvirtinta', render: (p) => dateTime(p.confirmed_at)}, {label: 'Pastaba', key: 'note'}], periods, {empty: 'Savikaina dar neregistruota.'}),
    can(state.user, 'approve') ? section('Registruoti savikainą', h('form', {onsubmit: async (e) => {
      e.preventDefault();
      const [y, m] = month.value.split('-');
      const last = new Date(Date.UTC(Number(y), Number(m), 0)).toISOString().slice(0, 10);
      const r = await guard(() => post('/api/journal', {date: last, kind: 'cogs', cogsPeriod: month.value, description: `Parduotų prekių savikaina ${month.value}${note.value ? ' – ' + note.value : ''}`,
        // The calculated lines (credited where the goods are kept) when the amount was not changed by hand.
        lines: calcLines?.length && calcFor?.period === month.value && Number(calcFor.total) === Number(String(amount.value).replace(',', '.')) ? calcLines
          : [{account: accounts.debit, debit: amount.value}, {account: accounts.credit, credit: amount.value}]}), 'Savikaina užregistruota.');
      if (r) cogs(body, state);
    }}, h('div', {class: 'form-grid'}, field('Mėnuo', month), field('Suma (EUR)', amount, 'Įrašas: D 6000 / K 204'), field('Pastaba', note)),
      h('div', {class: 'actions'}, h('button', {type: 'button', class: 'btn', onclick: calc}, 'Apskaičiuoti pagal prekių judėjimą'), h('button', {class: 'btn btn-primary'}, 'Registruoti')))) : null,
    calcBox);
}
