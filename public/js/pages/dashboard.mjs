// Apžvalga: status rows with a colour each – what is done, what is due, what is late. A row opens to show what stands
// behind it; "Tvarkyti eilutes" chooses the rows, their order and the limits behind the colours.
import {h, clear, get, post, put, pageHeader, input, field, guard, can, modal, toast, tip, confirmDialog} from '../core.mjs';

const LEVEL = {ok: 'Tvarkoje', warn: 'Reikia padaryti', error: 'Vėluoja'};
const LIMITS = [
  ['bankYellow', 'Bankas: mėnuo turi būti suvestas per (mėn.)', 'Pvz. 1 – lapkritis turi būti suvestas iki gruodžio pabaigos; vėliau eilutė pagelsta.'],
  ['bankRed', 'Bankas: raudona, kai atsiliekama daugiau nei (mėn.)'],
  ['soonDays', 'Deklaracijos: geltona, kai iki termino lieka (d.)'],
  ['debtRedDays', 'Skolos: raudona, kai vėluojama daugiau nei (d.)'],
  ['payrollDay', 'Atlyginimai: praėjęs mėnuo patvirtinamas iki mėnesio dienos'],
  ['lockYellow', 'Užrakinimas: mėnuo užrakinamas per (mėn.)'],
  ['lockRed', 'Užrakinimas: raudona, kai atsiliekama daugiau nei (mėn.)'],
];

export async function render(main, rest, state) {
  const out = h('div', {class: 'status-rows', id: 'overview'}), head = h('div', {class: 'status-summary'});
  const open = new Set();
  let data;

  const markFiled = (f) => {
    const on = input({type: 'date', value: data.today}), ref = input({placeholder: 'pvz., EDS registracijos Nr.'});
    const m = modal(`${f.payment ? 'Sumokėta' : 'Pateikta'}: ${f.title} (${f.period})`, h('form', {onsubmit: (e) => { e.preventDefault(); guard(async () => {
      await post('/api/tax-filings', {form: f.form, period: f.period, filedOn: on.value, reference: ref.value});
      m.close(); toast('Pažymėta.', 'ok'); await load();
    }); }}, field(f.payment ? 'Sumokėta' : 'Pateikta', on), field('Registracijos Nr. / nuoroda', ref), h('div', {class: 'actions'}, h('button', {class: 'btn btn-primary'}, 'Išsaugoti'))));
  };

  const row = (r) => {
    const body = h('div', {class: 'status-body', hidden: !open.has(r.key)},
      r.items.length ? h('ul', {class: 'status-items'}, r.items.map((i) => h('li', {class: `lvl-${i.level}`}, h('span', {class: 'dot'}), i.link ? h('a', {href: i.link}, i.text) : i.text,
        i.filing && can(state.user, 'approve') ? h('button', {type: 'button', class: 'btn btn-small', onclick: () => markFiled(i.filing)}, i.filing.payment ? 'Pažymėti sumokėta' : 'Pažymėti pateikta') : null))) : null,
      h('div', {class: 'actions'}, h('a', {class: 'btn btn-small', href: r.link}, 'Atidaryti'),
        r.lateAll && can(state.user, 'approve') ? h('button', {type: 'button', class: 'btn btn-small', onclick: () => guard(async () => {
          if (!await confirmDialog('Pažymėti pateiktomis', `Pažymėti visus ${r.lateAll.length} vėluojančius laikotarpius kaip pateiktus (pvz., jie pateikti dar prieš pradedant naudotis programa)?`, 'Pažymėti')) return;
          for (const i of r.lateAll) await post('/api/tax-filings', {form: i.form, period: i.period, filedOn: i.due, note: 'Pažymėta kartu su kitomis vėluojančiomis'});
          toast('Pažymėta.', 'ok'); await load();
        })}, `Visi vėluojantys (${r.lateAll.length}) jau pateikti`) : null));
    const toggle = () => { if (open.has(r.key)) open.delete(r.key); else open.add(r.key); body.hidden = !open.has(r.key); btn.setAttribute('aria-expanded', String(open.has(r.key))); };
    const btn = h('button', {type: 'button', class: 'status-head', 'aria-expanded': String(open.has(r.key)), onclick: toggle},
      h('span', {class: 'status-light', title: LEVEL[r.level]}), h('span', {class: 'status-title'}, r.title), h('strong', {class: 'status-value'}, r.value), h('span', {class: 'status-detail'}, r.detail), h('span', {class: 'status-chevron', 'aria-hidden': 'true'}, '›'));
    return h('section', {class: `status-row lvl-${r.level}`, 'data-key': r.key}, btn, body);
  };

  const customise = () => {
    let list = data.available.map((a) => ({...a}));
    const limits = Object.fromEntries(LIMITS.map(([k]) => [k, input({type: 'number', min: '0', max: '366', value: String(data.settings.limits[k]), style: {maxWidth: '6rem'}})]));
    const box = h('ul', {class: 'row-picker'});
    const draw = () => clear(box, list.map((a, i) => {
      const on = h('input', {type: 'checkbox', checked: !a.hidden, onchange: (e) => { a.hidden = !e.target.checked; }});
      const move = (d) => () => { const j = i + d; if (j < 0 || j >= list.length) return; [list[i], list[j]] = [list[j], list[i]]; draw(); };
      return h('li', null, h('label', null, on, h('span', null, a.title)), h('span', {class: 'row-moves'},
        h('button', {type: 'button', class: 'btn btn-small', title: 'Aukštyn', 'aria-label': `${a.title}: aukštyn`, disabled: i === 0, onclick: move(-1)}, '↑'),
        h('button', {type: 'button', class: 'btn btn-small', title: 'Žemyn', 'aria-label': `${a.title}: žemyn`, disabled: i === list.length - 1, onclick: move(1)}, '↓')));
    }));
    draw();
    const m = modal('Tvarkyti eilutes', h('form', {onsubmit: (e) => { e.preventDefault(); guard(async () => {
      await put('/api/overview/settings', {hidden: list.filter((a) => a.hidden).map((a) => a.key), order: list.map((a) => a.key), limits: Object.fromEntries(LIMITS.map(([k]) => [k, Number(limits[k].value)]))});
      m.close(); toast('Išsaugota.', 'ok'); await load();
    }); }},
    h('p', {class: 'hint'}, 'Pažymėkite, kurias eilutes rodyti, ir rodyklėmis sudėliokite eilę. Rodomos tik jūsų įmonei aktualios eilutės.'), box,
    h('details', {class: 'more'}, h('summary', null, 'Terminai, pagal kuriuos keičiasi spalvos'), LIMITS.map(([k, label, hint]) => field(label, limits[k], hint))),
    h('div', {class: 'actions'}, h('button', {class: 'btn btn-primary'}, 'Išsaugoti'),
      h('button', {type: 'button', class: 'btn', onclick: () => guard(async () => { await put('/api/overview/settings', {}); m.close(); await load(); })}, 'Grąžinti numatytąsias'))));
  };

  const load = async () => {
    data = await get('/api/overview');
    const s = data.summary;
    clear(head, h('span', {class: 'pill lvl-error'}, `Vėluoja: ${s.error}`), h('span', {class: 'pill lvl-warn'}, `Reikia padaryti: ${s.warn}`), h('span', {class: 'pill lvl-ok'}, `Tvarkoje: ${s.ok}`),
      can(state.user, 'settings') ? h('button', {type: 'button', class: 'btn btn-small', id: 'overview-customise', onclick: customise}, 'Tvarkyti eilutes') : null);
    clear(out, data.rows.length ? data.rows.map(row) : h('p', {class: 'hint'}, 'Visos eilutės paslėptos. Spauskite „Tvarkyti eilutes“.'));
  };
  clear(main, pageHeader('Apžvalga'), head, out,
    h('p', {class: 'hint'}, 'Pardavimai, pelnas ir pinigai – ', h('a', {href: '#/vadovas'}, 'Vadovo suvestinėje'), '.',
      tip('Žalia – tvarkoje, geltona – reikia padaryti, raudona – vėluoja. Spustelėjus eilutę matyti, kas už jos slypi.')));
  await load();
}
