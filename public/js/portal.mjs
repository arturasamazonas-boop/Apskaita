// The portal at "/" (ACCOUNTS=true): sign in or register with a 6-digit code sent by e-mail, the list of the
// person's companies, a new company, members and invitations. A company opens under /c/<slug>/.
import {h, clear, get, post, put, del, setCsrf, input, select, field, table, modal, guard, toast, confirmDialog, date} from './core.mjs';

const root = document.getElementById('app');
const ROLE = {admin: 'Administratorius', accountant: 'Buhalteris', readonly: 'Tik peržiūra'};
const defaultOf = (list) => list.find((c) => c.isDefault) || list[0];
/** Only addresses inside this site's companies are followed after signing in. */
const nextUrl = () => { const n = new URLSearchParams(location.search).get('next') || ''; return /^\/c\/[a-z0-9][a-z0-9-]{1,40}\/(#.*)?$/.test(n) || /^\/oauth\/authorize\?[^#\\]*$/.test(n) ? n : ''; };
let me = null;

// ---------------------------------------------------------------- sign in / register
function emailView(message = '', value = '') {
  const email = input({type: 'email', autocomplete: 'email', required: true, value, placeholder: 'vardas@imone.lt'});
  const err = h('p', {class: 'form-error', role: 'alert'}, message);
  const btn = h('button', {class: 'btn btn-primary btn-block'}, 'Gauti kodą');
  const demoLink = h('div', {class: 'login-demo'});
  clear(root, h('main', {class: 'login'}, h('form', {class: 'card login-card', onsubmit: async (e) => {
    e.preventDefault(); err.textContent = ''; btn.disabled = true;
    try { const r = await post('/api/account/code', {email: email.value}); codeView(email.value.trim(), r); }
    catch (x) { if (x.body?.code === 'too_soon') return codeView(email.value.trim(), {minutes: 10, resendIn: x.body.wait || 60}); err.textContent = x.message; btn.disabled = false; }
  }}, h('h1', null, 'Apskaita'),
  h('p', {class: 'muted'}, 'Prisijunkite arba užsiregistruokite savo el. paštu. Atsiųsime 6 skaitmenų kodą – slaptažodžio nereikia.'),
  field('El. paštas', email), err, btn, demoLink,
    h('p', {class: 'login-tools'}, h('a', {href: '/palukanos'}, 'Palūkanų skaičiuoklė'), ' – nemokama, be prisijungimo; sutartis lieka jūsų naršyklėje.'))));
  email.focus();
  get('/api/account/demo').then((r) => { if (r.demo) clear(demoLink, h('span', null, 'Norite tik apsižvalgyti?'), h('a', {class: 'btn btn-block', href: r.demo.url}, 'Atidaryti demonstracinę įmonę'), h('span', {class: 'hint'}, 'Be prisijungimo. Duomenys bendri visiems lankytojams.')); }).catch(() => {});
}

function codeView(email, info) {
  const code = input({inputmode: 'numeric', autocomplete: 'one-time-code', maxlength: 6, pattern: '[0-9]{6}', required: true, class: 'code-input', 'aria-label': '6 skaitmenų kodas', placeholder: '••••••'});
  const err = h('p', {class: 'form-error', role: 'alert'});
  const btn = h('button', {class: 'btn btn-primary btn-block'}, 'Prisijungti');
  let left = info.resendIn || 60;
  const again = h('button', {type: 'button', class: 'link', disabled: true}, `Siųsti kodą iš naujo (${left} s)`);
  const timer = setInterval(() => { left--; if (left <= 0) { clearInterval(timer); again.disabled = false; again.textContent = 'Siųsti kodą iš naujo'; } else again.textContent = `Siųsti kodą iš naujo (${left} s)`; }, 1000);
  again.onclick = async () => { clearInterval(timer); try { codeView(email, await post('/api/account/code', {email})); toast('Naujas kodas išsiųstas.', 'ok'); } catch (x) { err.textContent = x.message; } };
  let busy = false;
  const submit = async () => {
    if (busy) return;
    busy = true; err.textContent = ''; btn.disabled = true;
    try {
      const r = await post('/api/account/verify', {email, code: code.value});
      clearInterval(timer); setCsrf(r.csrf);
      me = {user: r.user, companies: r.companies, demo: r.demo, isNew: r.isNew};
      afterSignIn();
    } catch (x) { err.textContent = x.message; code.value = ''; code.focus(); btn.disabled = false; busy = false; }
  };
  code.addEventListener('input', () => { code.value = code.value.replace(/\D/g, '').slice(0, 6); if (code.value.length === 6) submit(); });
  clear(root, h('main', {class: 'login'}, h('form', {class: 'card login-card', onsubmit: (e) => { e.preventDefault(); submit(); }},
    h('h1', null, 'Įveskite kodą'),
    h('p', {class: 'muted'}, 'Išsiuntėme 6 skaitmenų kodą adresu ', h('strong', null, email), `. Jis galioja ${info.minutes || 10} min. Jei laiško nematote, pažiūrėkite ir į šlamšto aplanką.`),
    field('Kodas iš laiško', code), err, btn,
    h('p', {class: 'login-links'}, again, ' · ', h('button', {type: 'button', class: 'link', onclick: () => { clearInterval(timer); emailView('', email); }}, 'Kitas el. paštas')),
    h('p', {class: 'hint'}, 'Šiame įrenginyje liksite prisijungę, kol patys neatsijungsite.'))));
  code.focus();
}

function afterSignIn() {
  const next = nextUrl();
  if (next) { location.href = next; return; }
  // Straight into the default company; the list of companies is at "/#imones".
  const go = defaultOf(me.companies);
  if (go && !['#imones', '#nauja'].includes(location.hash)) { location.href = go.url; return; }
  companiesView();
}

// ---------------------------------------------------------------- companies
function open(c) { location.href = c.url; }

async function newCompany(name) {
  const r = await guard(() => post('/api/account/companies', {name}), 'Įmonė sukurta.');
  if (r) open(r);
}

/** The form of a new company: on the page while there are none, otherwise in a dialog. */
function newCompanyForm() {
  const nameIn = input({required: true, minlength: 2, maxlength: 120, placeholder: 'pvz. UAB Pavyzdys', 'aria-label': 'Naujos įmonės pavadinimas'});
  const create = h('button', {class: 'btn btn-primary'}, 'Sukurti ir atidaryti');
  return h('form', {class: 'new-company', onsubmit: async (e) => { e.preventDefault(); create.disabled = true; create.textContent = 'Kuriama…'; await newCompany(nameIn.value); create.disabled = false; create.textContent = 'Sukurti ir atidaryti'; }},
    h('div', {class: 'new-company-row'}, nameIn, create),
    h('p', {class: 'hint'}, 'Įmonė turės atskirus duomenis: sąskaitų planą, dokumentus, banką, darbuotojus.'));
}
function newCompanyDialog() { modal('Nauja įmonė', newCompanyForm()); }

function companiesView() {
  const u = me.user;
  const setDefault = async (c) => { if (await guard(() => put('/api/account/default', {companyId: c.id}), `Prisijungus atsidarys „${c.name}“.`)) refresh(); };
  const rows = me.companies.map((c) => h('li', {class: ['company-card', c.isDefault && 'is-default']},
    c.isDefault ? h('span', {class: 'co-star on', title: 'Numatytoji – atsidaro prisijungus', role: 'img', 'aria-label': 'Numatytoji įmonė'}, '★')
      : h('button', {class: 'co-star', title: 'Padaryti numatytąja – atsidarys prisijungus', 'aria-label': 'Padaryti numatytąja', onclick: () => setDefault(c)}, '☆'),
    h('a', {class: 'co-main', href: c.url},
      h('span', {class: 'co-name'}, c.name, c.isDefault ? h('span', {class: 'badge badge-ok'}, 'Numatytoji') : null),
      h('span', {class: 'co-meta'}, `${ROLE[c.role]}${c.members > 1 ? ` · ${c.members} nariai` : ''}`)),
    c.role === 'admin' ? h('button', {class: 'btn btn-small', onclick: () => companyDialog(c)}, 'Nariai ir nustatymai') : null,
    h('a', {class: 'btn btn-primary btn-small', href: c.url}, 'Atidaryti')));
  const profile = input({value: u.name || '', placeholder: 'Vardas, pavardė', 'aria-label': 'Jūsų vardas'});
  clear(root,
    h('header', {class: 'topbar'}, h('span', {class: 'brand'}, 'Apskaita'),
      h('div', {class: 'userbox'}, h('span', null, u.name ? `${u.name} · ${u.email}` : u.email), h('button', {class: 'btn btn-small', onclick: logout}, 'Atsijungti'))),
    h('main', {class: 'portal'},
      me.isNew || !u.name ? h('form', {class: 'card', onsubmit: async (e) => { e.preventDefault(); const r = await guard(() => put('/api/account/profile', {name: profile.value}), 'Išsaugota.'); if (r) { me.user = r; me.isNew = false; companiesView(); } }},
        h('h2', null, me.isNew ? 'Sveiki prisijungę!' : 'Jūsų vardas'), h('p', {class: 'muted'}, 'Įrašykite vardą – jis bus rodomas įmonių nariams ir dokumentuose, kuriuos patvirtinsite.'),
        h('div', {class: 'new-company-row'}, profile, h('button', {class: 'btn'}, 'Išsaugoti'))) : null,
      h('div', {class: 'portal-head'}, h('h1', null, 'Jūsų įmonės'),
        h('div', {class: 'actions'}, h('button', {class: 'btn', title: 'Prijungti Claude ar kitą AI asistentą, kad jis galėtų įkelti dokumentus ir vesti apskaitą', onclick: connectorDialog}, 'AI jungtis'), me.demo ? h('a', {class: 'btn', href: me.demo.url, title: 'Bendra visiems: galima žiūrėti ir bandyti įvesti duomenis'}, 'Demonstracinė įmonė') : null,
          me.companies.length ? h('button', {class: 'btn btn-primary', onclick: newCompanyDialog}, '+ Nauja įmonė') : null)),
      me.companies.length
        ? h('div', null, h('ul', {class: 'card company-list'}, rows),
          me.companies.length > 1 ? h('p', {class: 'hint'}, '★ žymi įmonę, kuri atsidaro prisijungus. Kitą pasirinksite paspaudę ☆.') : null)
        : h('div', {class: 'card'}, h('h2', null, 'Sukurkite pirmąją įmonę'),
          h('p', {class: 'muted'}, 'Jei jus kas nors pakvietė šiuo el. pašto adresu, įmonė čia atsiras pati.'), newCompanyForm())));
  if (location.hash === '#nauja' && me.companies.length) newCompanyDialog();
  if (location.hash === '#nauja') root.querySelector('.new-company input')?.focus();
}

/** The address to give to an AI assistant, and the connections already approved. */
async function connectorDialog() {
  const box = h('div', {class: 'co-dialog'}, h('p', {class: 'loading'}, 'Kraunama…'));
  modal('AI jungtis (MCP)', box, {wide: true});
  const load = async () => {
    const d = await get('/api/account/connections');
    const addr = input({value: d.url, readonly: true, 'aria-label': 'Jungties adresas', onfocus: (e) => e.target.select()});
    clear(box,
      h('p', null, 'Per šią jungtį Claude ar kitas AI asistentas gali jūsų vardu ir su jūsų teisėmis vesti įmonių apskaitą: įkelti banko išrašus ir sąskaitas, tvirtinti juodraščius, sudengti banką, registruoti įrašus didžiojoje knygoje ir atsakyti apie įmonių duomenis. Dokumentą jis priskiria įmonei pagal IBAN ir įmonės kodą; jo įrašai programoje pažymėti žyma „AI jungtis“.'),
      h('h3', null, 'Jungties adresas'),
      h('div', {class: 'new-company-row'}, addr, h('button', {class: 'btn', onclick: async () => { try { await navigator.clipboard.writeText(d.url); toast('Nukopijuota.', 'info'); } catch { addr.select(); } }}, 'Kopijuoti')),
      h('p', {class: 'hint'}, 'Claude: Settings → Connectors → Add custom connector → įklijuokite šį adresą → Connect. Tada prisijunkite savo el. paštu ir patvirtinkite.'),
      h('h3', null, 'Prijungta'),
      d.connections.length ? table([{label: 'Programa', key: 'client'}, {label: 'Prijungta', render: (c) => date(c.createdAt)}, {label: 'Naudota', render: (c) => (c.lastUsedAt ? date(c.lastUsedAt) : '–')},
        {label: '', render: (c) => h('button', {class: 'btn btn-small btn-danger', onclick: async () => { if (await guard(() => del(`/api/account/connections/${c.id}`), 'Jungtis nutraukta.')) load(); }}, 'Atjungti')}], d.connections)
        : h('p', {class: 'muted'}, 'Dar niekas neprijungta.'));
  };
  load().catch((e) => clear(box, h('p', {class: 'form-error'}, e.message)));
}

async function refresh() { me = {...(await get('/api/account/me')), isNew: false}; companiesView(); }

async function companyDialog(c) {
  const box = h('div');
  const nameIn = input({value: c.name, required: true, minlength: 2, maxlength: 120, 'aria-label': 'Įmonės pavadinimas'});
  let m = null;
  const email = input({type: 'email', required: true, placeholder: 'el. paštas'}), role = select(Object.entries(ROLE), 'accountant');
  const draw = async () => {
    const d = await get(`/api/account/companies/${c.id}/members`);
    clear(box,
      table([{label: 'El. paštas', key: 'email'}, {label: 'Vardas', key: 'name'},
        {label: 'Teisės', render: (m) => { const sel = select(Object.entries(ROLE), m.role, {'aria-label': `${m.email} teisės`}); sel.onchange = async () => { await guard(() => put(`/api/account/companies/${c.id}/members/${m.id}`, {role: sel.value}), 'Teisės pakeistos.'); draw(); }; return sel; }},
        {label: 'Paskutinį kartą atidarė', render: (m) => date(m.last_opened_at)},
        {label: '', render: (m) => (m.self ? h('span', {class: 'hint'}, 'tai jūs') : h('button', {class: 'btn btn-small btn-danger', onclick: async () => { if (await confirmDialog('Pašalinti narį?', `${m.email} nebegalės atidaryti įmonės „${c.name}“.`, 'Pašalinti') && await guard(() => del(`/api/account/companies/${c.id}/members/${m.id}`), 'Narys pašalintas.')) draw(); }}, 'Pašalinti'))}], d.members),
      d.invitations.length ? h('div', null, h('h3', null, 'Pakviesti, dar neprisijungę'), table([{label: 'El. paštas', key: 'email'}, {label: 'Teisės', render: (i) => ROLE[i.role]}, {label: 'Pakviesta', render: (i) => date(i.created_at)},
        {label: '', render: (i) => h('button', {class: 'btn btn-small', onclick: async () => { if (await guard(() => del(`/api/account/companies/${c.id}/invitations/${i.id}`), 'Kvietimas atšauktas.')) draw(); }}, 'Atšaukti')}], d.invitations)) : null);
  };
  m = modal(c.name, h('div', {class: 'co-dialog'},
    h('form', {onsubmit: async (e) => { e.preventDefault(); if (nameIn.value.trim() === c.name) return; if (await guard(() => put(`/api/account/companies/${c.id}`, {name: nameIn.value}), 'Pervadinta.')) { m.close(); refresh(); } }},
      h('h3', null, 'Pavadinimas'), h('div', {class: 'new-company-row'}, nameIn, h('button', {class: 'btn'}, 'Išsaugoti'))),
    h('h3', null, 'Nariai'), box,
    h('form', {onsubmit: async (e) => {
      e.preventDefault();
      const r = await guard(() => post(`/api/account/companies/${c.id}/members`, {email: email.value, role: role.value}));
      if (r) { toast(r.added ? 'Narys pridėtas – įmonę jis matys iš karto.' : `Kvietimas įrašytas${r.mailed ? ' ir išsiųstas el. paštu' : ''}: įmonė atsiras, kai žmogus prisijungs šiuo adresu.`, 'ok'); email.value = ''; draw(); }
    }}, h('h3', null, 'Pakviesti žmogų'), h('div', {class: 'filters'}, field('El. paštas', email), field('Teisės', role), h('button', {class: 'btn btn-primary'}, 'Pakviesti')),
    h('p', {class: 'hint'}, 'Administratorius gali viską, taip pat kviesti narius. Buhalteris įveda ir tvirtina dokumentus. „Tik peržiūra“ nieko nekeičia.')),
    h('div', {class: 'co-danger'}, h('button', {type: 'button', class: 'btn btn-small btn-danger', onclick: async () => {
      if (!(await confirmDialog(`Archyvuoti „${c.name}“?`, 'Įmonė dings iš visų jos narių sąrašų ir jos nebebus galima atidaryti. Duomenys neištrinami – juos galima grąžinti kreipiantis į sistemos administratorių.', 'Archyvuoti'))) return;
      if (await guard(() => del(`/api/account/companies/${c.id}`), 'Įmonė archyvuota.')) { m.close(); refresh(); }
    }}, 'Archyvuoti įmonę'), h('span', {class: 'hint'}, 'Įmonė dings iš sąrašų; duomenys lieka.'))), {wide: true});
  await draw();
}

async function logout() { await post('/api/account/logout').catch(() => {}); me = null; emailView(); }

// ---------------------------------------------------------------- start
window.addEventListener('unauthenticated', () => { if (me) { me = null; emailView('Sesija baigėsi – prisijunkite iš naujo.'); } });
(async () => {
  try {
    const r = await get('/api/account/me');
    setCsrf(r.csrf); me = {...r, isNew: false};
    // Opening the site while signed in leads to the default company; the list is at "/#imones".
    if (!location.hash && !nextUrl()) { const go = defaultOf(r.companies); if (go) { location.replace(go.url); return; } }
    if (nextUrl()) { location.replace(nextUrl()); return; }
    companiesView();
  } catch (e) {
    if (e.status === 401) emailView(); else emailView(e.message);
  }
})();
window.addEventListener('hashchange', () => { if (me && ['#imones', '#nauja', ''].includes(location.hash)) companiesView(); });
