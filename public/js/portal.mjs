// The portal at "/" (ACCOUNTS=true): sign in or register with a 6-digit code sent by e-mail, the list of the
// person's companies, a new company, members and invitations. A company opens under /c/<slug>/.
import {h, clear, get, post, put, del, setCsrf, input, select, field, table, modal, guard, toast, confirmDialog, promptDialog, date} from './core.mjs';

const root = document.getElementById('app');
const ROLE = {admin: 'Administratorius', accountant: 'Buhalteris', readonly: 'Tik peržiūra'};
const LAST = 'apskaita:last-company';
const remember = (slug) => { try { localStorage.setItem(LAST, slug); } catch { /* private mode */ } };
const lastSlug = () => { try { return localStorage.getItem(LAST) || ''; } catch { return ''; } };
/** Only addresses inside this site's companies are followed after signing in. */
const nextUrl = () => { const n = new URLSearchParams(location.search).get('next') || ''; return /^\/c\/[a-z0-9][a-z0-9-]{1,40}\/(#.*)?$/.test(n) ? n : ''; };
let me = null;

// ---------------------------------------------------------------- sign in / register
function emailView(message = '', value = '') {
  const email = input({type: 'email', autocomplete: 'email', required: true, value, placeholder: 'vardas@imone.lt'});
  const err = h('p', {class: 'form-error', role: 'alert'}, message);
  const btn = h('button', {class: 'btn btn-primary btn-block'}, 'Gauti kodą');
  clear(root, h('main', {class: 'login'}, h('form', {class: 'card login-card', onsubmit: async (e) => {
    e.preventDefault(); err.textContent = ''; btn.disabled = true;
    try { const r = await post('/api/account/code', {email: email.value}); codeView(email.value.trim(), r); }
    catch (x) { if (x.body?.code === 'too_soon') return codeView(email.value.trim(), {minutes: 10, resendIn: x.body.wait || 60}); err.textContent = x.message; btn.disabled = false; }
  }}, h('h1', null, 'Apskaita'),
  h('p', {class: 'muted'}, 'Prisijunkite arba užsiregistruokite savo el. paštu. Atsiųsime 6 skaitmenų kodą – slaptažodžio nereikia.'),
  field('El. paštas', email), err, btn)));
  email.focus();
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
      me = {user: r.user, companies: r.companies, isNew: r.isNew};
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
  // Straight into the company when there is only one to choose from, or the one opened last on this device.
  if (!me.isNew && location.hash !== '#imones') {
    const go = me.companies.length === 1 ? me.companies[0] : me.companies.find((c) => c.slug === lastSlug());
    if (go) { location.href = go.url; return; }
  }
  companiesView();
}

// ---------------------------------------------------------------- companies
function open(c) { remember(c.slug); location.href = c.url; }

async function newCompany(name) {
  const r = await guard(() => post('/api/account/companies', {name}), 'Įmonė sukurta.');
  if (r) open(r);
}

function companiesView() {
  const u = me.user;
  const nameIn = input({required: true, minlength: 2, maxlength: 120, placeholder: 'pvz. UAB Pavyzdys', 'aria-label': 'Naujos įmonės pavadinimas'});
  const create = h('button', {class: 'btn btn-primary'}, 'Sukurti ir atidaryti');
  const cards = me.companies.map((c) => h('article', {class: 'card company-card'},
    h('h2', null, h('a', {href: c.url, onclick: (e) => { e.preventDefault(); open(c); }}, c.name)),
    h('p', {class: 'muted'}, `${ROLE[c.role]}${c.members > 1 ? ` · ${c.members} nariai` : ''}${c.lastOpened ? ` · atidaryta ${date(c.lastOpened)}` : ''}`),
    h('div', {class: 'actions'}, h('button', {class: 'btn btn-primary', onclick: () => open(c)}, 'Atidaryti'),
      c.role === 'admin' ? h('button', {class: 'btn', onclick: () => membersDialog(c)}, 'Nariai') : null,
      c.role === 'admin' ? h('button', {class: 'btn', onclick: async () => {
        const n = await promptDialog(`Pervadinti „${c.name}“`, 'Naujas pavadinimas', {minLength: 2});
        if (n && await guard(() => put(`/api/account/companies/${c.id}`, {name: n}), 'Pervadinta.')) refresh();
      }}, 'Pervadinti') : null,
      c.role === 'admin' ? h('button', {class: 'btn btn-danger', onclick: async () => {
        if (!(await confirmDialog(`Archyvuoti „${c.name}“?`, 'Įmonė dings iš visų jos narių sąrašų ir jos nebebus galima atidaryti. Duomenys neištrinami – juos galima grąžinti kreipiantis į sistemos administratorių.', 'Archyvuoti'))) return;
        if (await guard(() => del(`/api/account/companies/${c.id}`), 'Įmonė archyvuota.')) refresh();
      }}, 'Archyvuoti') : null)));
  const profile = input({value: u.name || '', placeholder: 'Vardas, pavardė', 'aria-label': 'Jūsų vardas'});
  clear(root,
    h('header', {class: 'topbar'}, h('span', {class: 'brand'}, 'Apskaita'),
      h('div', {class: 'userbox'}, h('span', null, u.name ? `${u.name} · ${u.email}` : u.email), h('button', {class: 'btn btn-small', onclick: logout}, 'Atsijungti'))),
    h('main', {class: 'portal'},
      me.isNew || !u.name ? h('form', {class: 'card', onsubmit: async (e) => { e.preventDefault(); const r = await guard(() => put('/api/account/profile', {name: profile.value}), 'Išsaugota.'); if (r) { me.user = r; me.isNew = false; companiesView(); } }},
        h('h2', null, me.isNew ? 'Sveiki prisijungę!' : 'Jūsų vardas'), h('p', {class: 'muted'}, 'Įrašykite vardą – jis bus rodomas įmonių nariams ir dokumentuose, kuriuos patvirtinsite.'),
        h('div', {class: 'filters'}, field('Vardas, pavardė', profile), h('button', {class: 'btn'}, 'Išsaugoti'))) : null,
      h('h1', null, 'Jūsų įmonės'),
      me.companies.length ? h('div', {class: 'company-grid'}, cards) : h('p', {class: 'muted'}, 'Įmonių dar neturite. Sukurkite pirmąją žemiau – arba palaukite kvietimo: jei kas nors pakvies šį el. pašto adresą, įmonė atsiras čia.'),
      h('form', {id: 'nauja', class: 'card', onsubmit: async (e) => { e.preventDefault(); create.disabled = true; create.textContent = 'Kuriama…'; await newCompany(nameIn.value); create.disabled = false; create.textContent = 'Sukurti ir atidaryti'; }},
        h('h2', null, 'Nauja įmonė'), h('p', {class: 'muted'}, 'Kiekviena įmonė turi atskirus duomenis: sąskaitų planą, dokumentus, banką, darbuotojus. Įmonių galite turėti kiek reikia ir pereiti iš vienos į kitą programos viršuje.'),
        h('div', {class: 'filters'}, field('Pavadinimas', nameIn), create))));
  if (location.hash === '#nauja') nameIn.focus();
}

async function refresh() { me = {...(await get('/api/account/me')), isNew: false}; companiesView(); }

async function membersDialog(c) {
  const box = h('div');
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
  modal(`Nariai – ${c.name}`, h('div', null, box,
    h('form', {onsubmit: async (e) => {
      e.preventDefault();
      const r = await guard(() => post(`/api/account/companies/${c.id}/members`, {email: email.value, role: role.value}));
      if (r) { toast(r.added ? 'Narys pridėtas – įmonę jis matys iš karto.' : `Kvietimas įrašytas${r.mailed ? ' ir išsiųstas el. paštu' : ''}: įmonė atsiras, kai žmogus prisijungs šiuo adresu.`, 'ok'); email.value = ''; draw(); }
    }}, h('h3', null, 'Pakviesti žmogų'), h('div', {class: 'filters'}, field('El. paštas', email), field('Teisės', role), h('button', {class: 'btn btn-primary'}, 'Pakviesti')),
    h('p', {class: 'hint'}, 'Administratorius gali viską, taip pat kviesti narius. Buhalteris įveda ir tvirtina dokumentus. „Tik peržiūra“ nieko nekeičia.'))), {wide: true});
  await draw();
}

async function logout() { await post('/api/account/logout').catch(() => {}); try { localStorage.removeItem(LAST); } catch { /* ignore */ } me = null; emailView(); }

// ---------------------------------------------------------------- start
window.addEventListener('unauthenticated', () => { if (me) { me = null; emailView('Sesija baigėsi – prisijunkite iš naujo.'); } });
(async () => {
  try {
    const r = await get('/api/account/me');
    setCsrf(r.csrf); me = {...r, isNew: false};
    // Opening the site while signed in leads to the company used last; the list is at "/#imones".
    if (!location.hash && !nextUrl()) { const go = r.companies.length === 1 ? r.companies[0] : r.companies.find((c) => c.slug === lastSlug()); if (go) { location.replace(go.url); return; } }
    if (nextUrl()) { location.replace(nextUrl()); return; }
    companiesView();
  } catch (e) {
    if (e.status === 401) emailView(); else emailView(e.message);
  }
})();
window.addEventListener('hashchange', () => { if (me && ['#imones', '#nauja', ''].includes(location.hash)) companiesView(); });
