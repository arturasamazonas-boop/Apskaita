// App shell: login, navigation, hash router, onboarding wizard.
import {h, clear, get, post, put, api, setCsrf, toast, showError, guard, field, input, select, pageHeader, section, can, debounce, ENV_LABEL, BASE, ACCOUNTS} from './core.mjs';
import {rekvizitaiButton} from './lib/company-fill.mjs';

export const state = {user: null, company: null};
// Page modules by first hash segment.
const PAGES = {
  apzvalga: ['Apžvalga', () => import('./pages/dashboard.mjs')],
  vadovas: ['Vadovo suvestinė', () => import('./pages/director.mjs')],
  'menesio-uzdarymas': ['Mėnesio uždarymas', () => import('./pages/month-close.mjs')],
  'mokesciu-kalendorius': ['Mokesčių kalendorius', () => import('./pages/tax-calendar.mjs')],
  deze: ['Dokumentų dėžutė', () => import('./pages/inbox.mjs')],
  pardavimai: ['Pardavimai', () => import('./pages/sales.mjs')],
  pirkimai: ['Pirkimai', () => import('./pages/purchases.mjs')],
  bankas: ['Bankas ir mokėjimai', () => import('./pages/bank.mjs')],
  dokumentai: ['Dokumentai', () => import('./pages/vault.mjs')],
  kontaktai: ['Pirkėjai / Tiekėjai', () => import('./pages/contacts.mjs')],
  prekes: ['Prekės / Paslaugos', () => import('./pages/products.mjs')],
  saskaitos: ['Sąskaitų planas', () => import('./pages/chart.mjs')],
  rekvizitai: ['Įmonė iš rekvizitai.lt', () => import('./pages/rekvizitai.mjs')],
  atlyginimai: ['Atlyginimai', () => import('./pages/payroll.mjs')],
  ataskaitos: ['Ataskaitos', () => import('./pages/reports.mjs')],
  finansines: ['Finansinės ataskaitos', () => import('./pages/statements.mjs')],
  'skolu-aktas': ['Skolų suderinimo aktas', () => import('./pages/debt-act.mjs')],
  fr0600: ['PVM deklaracija FR0600', () => import('./pages/fr0600.mjs')],
  turtas: ['Ilgalaikis turtas', () => import('./pages/assets.mjs')],
  pln204: ['PLN204 deklaracija', () => import('./pages/pln204.mjs')],
  sam: ['SAM pranešimas Sodrai', () => import('./pages/sam.mjs')],
  gpm313: ['GPM313 deklaracija', () => import('./pages/gpm313.mjs')],
  valiutos: ['Valiutų kursai', () => import('./pages/fx.mjs')],
  palukanos: ['Palūkanos', () => import('./pages/loans.mjs')],
  kasa: ['Kasa', () => import('./pages/cash.mjs')],
  mokejimai: ['Mokėjimų ruošimas', () => import('./pages/payments.mjs')],
  'metu-uzdarymas': ['Metų uždarymas', () => import('./pages/year-end.mjs')],
  'rc-rinkinys': ['Rinkinys Registrų centrui', () => import('./pages/rc-package.mjs')],
  integracijos: ['Integracijos', () => import('./pages/integrations.mjs')],
  nustatymai: ['Nustatymai', () => import('./pages/settings.mjs')],
};

// Top menu bar with drop-down menus. Items: [label, hash path, capability?] or '-' (separator).
export const MENU = [
  ['Žinynai', [['Prekės / Paslaugos', 'prekes'], ['Pirkėjai / Tiekėjai', 'kontaktai'], ['Sąskaitų planas', 'saskaitos'], ['Įmonė iš rekvizitai.lt', 'rekvizitai'], ['Darbuotojai', 'atlyginimai/darbuotojai'], '-',
    ['PVM kodai', 'nustatymai/pvm'], ['Dokumentų serijos', 'nustatymai/serijos'], ['Klasifikavimo taisyklės', 'nustatymai/taisykles']]],
  ['Dokumentai', [['Dokumentų dėžutė (įkėlimas)', 'deze'], ['Dokumentų archyvas', 'dokumentai'], ['Įkelti sutartį ar kitą dokumentą', 'dokumentai/naujas', 'write']]],
  ['Prekyba', [['Pardavimo sąskaitos', 'pardavimai'], ['Nauja pardavimo sąskaita', 'pardavimai/nauja', 'write'], ['Pasikartojančios sąskaitos', 'pardavimai/periodines'], ['Parduotuvių užsakymai', 'pardavimai/uzsakymai'], '-',
    ['Pirkimo sąskaitos', 'pirkimai'], ['Nauja pirkimo sąskaita', 'pirkimai/nauja', 'write']]],
  ['Likučiai', [['Prekių likučiai', 'prekes/likuciai'], ['Prekių judėjimas', 'prekes/judejimas'], ['Savikaina (COGS)', 'ataskaitos/savikaina']]],
  ['Turtas', [['Ilgalaikio turto sąrašas', 'turtas'], ['Nauja turto kortelė', 'turtas/naujas', 'write'], ['Nusidėvėjimo skaičiavimas', 'turtas/nusidevejimas']]],
  ['Finansai', [['Kasos orderiai (KPO / KIO)', 'kasa'], ['Naujas KPO (pajamos)', 'kasa/naujas/KPO', 'approve'], ['Naujas KIO (išlaidos)', 'kasa/naujas/KIO', 'approve'], ['Kasos knyga', 'kasa/knyga'], '-', ['Valiutų kursai', 'valiutos'], ['Valiutinių straipsnių perkainojimas', 'valiutos/perkainojimas'], '-', ['Palūkanos', 'palukanos'], ['Mokėjimų ruošimas (SEPA)', 'mokejimai'], ['Banko operacijos', 'bankas'], ['Banko išrašai', 'bankas/israsai'], ['Importuoti išrašą', 'bankas/importas', 'write'], ['Avansai', 'bankas/avansai'], ['Banko sąskaitos', 'bankas/saskaitos'], '-',
    ['Žurnalas ir rankiniai įrašai', 'ataskaitos/zurnalas'], ['Didžioji knyga', 'ataskaitos/knyga'], '-', ['Mėnesio uždarymas', 'menesio-uzdarymas']]],
  ['Atlyginimai', [['Darbo užmokesčio žiniaraščiai', 'atlyginimai'], ['GPM313 deklaracija (EDS forma)', 'gpm313'], ['SAM pranešimas Sodrai', 'sam'], ['Naujas žiniaraštis', 'atlyginimai/naujas', 'write'], ['Darbuotojai', 'atlyginimai/darbuotojai'], ['Tarifai ir parametrai', 'atlyginimai/parametrai']]],
  ['Ataskaitos', [['Vadovo suvestinė (rodikliai, P/N pagal mėnesius, pinigų prognozė)', 'vadovas'], '-', ['Balansas (2 VAS, 1 priedas)', 'finansines/balansas'], ['Sutrumpintas balansas (2 priedas)', 'finansines/balansas-sutrumpintas'], ['Labai mažų įmonių balansas (3 priedas)', 'finansines/balansas-trumpas'],
    ['Pelno (nuostolių) ataskaita (3 VAS, 1 priedas)', 'finansines/pelno-nuostoliu'], ['Trumpa pelno (nuostolių) ataskaita (2 priedas)', 'finansines/pelno-nuostoliu-trumpa'],
    ['Pinigų srautų ataskaita (5 VAS, netiesioginis būdas)', 'finansines/pinigu-srautai'], ['Pinigų srautų ataskaita (tiesioginis būdas)', 'finansines/pinigu-srautai-tiesioginis'],
    ['Nuosavo kapitalo pokyčių ataskaita (4 VAS)', 'finansines/nuosavo-kapitalo-pokyciai'], ['Metinis rinkinys Registrų centrui', 'rc-rinkinys'], '-',
    ['Mokesčių kalendorius ir pateikimai', 'mokesciu-kalendorius'], ['PVM deklaracija FR0600 (EDS forma)', 'fr0600'], ['GPM313 deklaracija (EDS forma)', 'gpm313'], ['PLN204 pelno mokesčio deklaracija (EDS forma)', 'pln204'], ['FR0600 skaičiavimo išklotinė', 'ataskaitos/pvm-deklaracija'], ['FR0564 duomenys (prekių tiekimas į ES)', 'ataskaitos/fr0564'], ['Pardavimų PVM registras', 'ataskaitos/pvm-pardavimai'], ['Pirkimų PVM registras', 'ataskaitos/pvm-pirkimai'], ['i.SAF eksportas', 'ataskaitos/isaf'], '-',
    ['Kitos ataskaitos', [['Apyvartos žiniaraštis (bandomasis balansas)', 'ataskaitos/bandomasis'], ['Didžioji knyga', 'ataskaitos/knyga'], ['Kasos knyga (272)', 'kasa/knyga'],
      ['Pelnas (nuostoliai) pagal sąskaitas', 'ataskaitos/pelnas'], ['Balansas pagal sąskaitas', 'ataskaitos/balansas'], '-',
      ['Pirkėjų skolos', 'ataskaitos/gautinos'], ['Skolos tiekėjams', 'ataskaitos/moketinos'], ['Skolų suderinimo aktas', 'skolu-aktas'], '-',
      ['Pardavimai', 'ataskaitos/pardavimai'], ['Užsakymų rodikliai', 'ataskaitos/operaciniai'], ['Pirkimai ir sąnaudos', 'ataskaitos/pirkimai'], ['Mokėjimų suvestinė', 'ataskaitos/mokejimai']]]]],
  ['Servisas', [['Įmonės duomenys', 'nustatymai/imone'], ['Kontavimo susiejimai', 'nustatymai/kontavimas'], ['Mėnesio uždarymas (kontrolinis sąrašas)', 'menesio-uzdarymas'], ['Laikotarpių užrakinimas', 'nustatymai/laikotarpiai'], ['Metų uždarymas', 'metu-uzdarymas'], ['Integracijos (e. parduotuvės)', 'integracijos'], '-',
    ['Naudotojai', 'nustatymai/naudotojai'], ['Audito žurnalas', 'nustatymai/auditas'], ['Foninės užduotys', 'nustatymai/uzduotys']]],
];
// Quick actions under the menu bar (like a desktop toolbar).
const TOOLBAR = [['Apžvalga', 'apzvalga'], ['Vadovo suvestinė', 'vadovas'], ['+ Pardavimas', 'pardavimai/nauja', 'write'], ['+ Pirkimas', 'pirkimai/nauja', 'write'], ['Įkelti dokumentus', 'deze', 'write'], ['Banko išrašas', 'bankas/importas', 'write'], ['+ Prekė', 'prekes/nauja', 'write']];

const root = document.getElementById('app');
let main, menubar;

function closeMenus(except) {
  menubar?.querySelectorAll('.menu-top[aria-expanded="true"]').forEach((b) => { if (b !== except) b.setAttribute('aria-expanded', 'false'); });
  menubar?.querySelectorAll('.menu-subtoggle[aria-expanded="true"]').forEach((b) => b.setAttribute('aria-expanded', 'false'));
}

function menuBar() {
  const allowed = (it) => it === '-' || !it[2] || can(state.user, it[2]);
  const tops = [];
  // Desktop drop-downs must stay inside the window: a long list scrolls, and a submenu (position: fixed, so the list's
  // scrolling does not clip it) opens beside its item on whichever side has room, moved up when it would run off the bottom.
  const desktop = () => window.matchMedia('(min-width: 821px)').matches;
  const fitList = (list) => { list.style.maxHeight = desktop() ? `${Math.max(160, window.innerHeight - list.getBoundingClientRect().top - 8)}px` : ''; };
  const placeSub = (tog, sub) => {
    if (!desktop()) { Object.assign(sub.style, {top: '', left: '', maxHeight: ''}); return; }
    sub.style.maxHeight = `${window.innerHeight - 16}px`;
    const r = tog.getBoundingClientRect(), w = sub.offsetWidth, ht = sub.offsetHeight;
    const left = r.right + w <= window.innerWidth - 8 ? r.right : Math.max(8, r.left - w);
    const top = Math.max(8, Math.min(r.top - 4, window.innerHeight - 8 - ht));
    Object.assign(sub.style, {left: `${left}px`, top: `${top}px`});
  };
  const closeSubs = (root) => root.querySelectorAll('.menu-subtoggle[aria-expanded="true"]').forEach((b) => b.setAttribute('aria-expanded', 'false'));
  const link = (it) => h('li', {role: 'none'}, h('a', {role: 'menuitem', href: `#/${it[1]}`, 'data-path': it[1], tabindex: '-1', onclick: () => closeMenus()}, it[0]));
  // Items: [label, path, cap?], '-' separator, or [label, [items…]] – a submenu opening to the side (▸).
  const entries = (items) => items.filter(allowed).map((it) => {
    if (it === '-') return h('li', {class: 'menu-sep', role: 'separator'});
    if (!Array.isArray(it[1])) return link(it);
    const sub = h('ul', {class: 'menu-list menu-sub', role: 'menu', 'aria-label': it[0]}, entries(it[1]));
    const tog = h('button', {class: 'menu-subtoggle', type: 'button', role: 'menuitem', 'aria-haspopup': 'true', 'aria-expanded': 'false', tabindex: '-1',
      onclick: (e) => { e.stopPropagation(); const open = tog.getAttribute('aria-expanded') !== 'true'; closeSubs(tog.closest('.menu-list')); tog.setAttribute('aria-expanded', String(open)); if (open) placeSub(tog, sub); },
      onkeydown: (e) => { if (e.key === 'ArrowRight' || e.key === 'Enter' || e.key === ' ') { e.preventDefault(); e.stopPropagation(); tog.setAttribute('aria-expanded', 'true'); placeSub(tog, sub); sub.querySelector('a, button')?.focus(); } }}, h('span', null, it[0]), h('span', {class: 'menu-arrow', 'aria-hidden': 'true'}, '▸'));
    sub.addEventListener('keydown', (e) => { if (e.key === 'ArrowLeft' || e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); tog.setAttribute('aria-expanded', 'false'); tog.focus(); } });
    const li = h('li', {role: 'none', class: 'menu-hassub'}, tog, sub);
    li.addEventListener('mouseenter', () => { if (window.matchMedia('(hover: hover) and (min-width: 821px)').matches) { closeSubs(li.parentElement); tog.setAttribute('aria-expanded', 'true'); placeSub(tog, sub); } });
    li.addEventListener('mouseleave', () => { if (window.matchMedia('(hover: hover) and (min-width: 821px)').matches) tog.setAttribute('aria-expanded', 'false'); });
    return li;
  });
  const bar = h('ul', {class: 'menubar', role: 'menubar', 'aria-label': 'Pagrindinis meniu'}, MENU.map(([label, items], i) => {
    const list = h('ul', {class: 'menu-list', role: 'menu', 'aria-label': label}, entries(items));
    // Keyboard order: the visible items of this level (links and submenu toggles, not the items inside closed submenus).
    const items$ = (ul = list) => [...ul.children].map((li) => li.querySelector(':scope > a, :scope > button')).filter(Boolean);
    const btn = h('button', {class: 'menu-top', type: 'button', role: 'menuitem', 'aria-haspopup': 'true', 'aria-expanded': 'false', tabindex: i ? '-1' : '0',
      onclick: () => { const open = btn.getAttribute('aria-expanded') !== 'true'; closeMenus(btn); btn.setAttribute('aria-expanded', String(open)); if (open) fitList(list); },
      onmouseenter: () => { if (window.matchMedia('(hover: hover) and (min-width: 821px)').matches && menubar.querySelector('.menu-top[aria-expanded="true"]')) { closeMenus(btn); btn.setAttribute('aria-expanded', 'true'); fitList(list); } },
      onkeydown: (e) => {
        const k = e.key;
        if (k === 'ArrowDown' || k === 'Enter' || k === ' ') { e.preventDefault(); closeMenus(btn); btn.setAttribute('aria-expanded', 'true'); fitList(list); items$()[0]?.focus(); }
        else if (k === 'ArrowRight' || k === 'ArrowLeft') { e.preventDefault(); const j = (i + (k === 'ArrowRight' ? 1 : tops.length - 1)) % tops.length; const wasOpen = btn.getAttribute('aria-expanded') === 'true'; closeMenus(); tops[j].focus(); if (wasOpen) { tops[j].setAttribute('aria-expanded', 'true'); fitList(tops[j].nextElementSibling); } }
        else if (k === 'Escape') closeMenus();
      }}, label);
    list.addEventListener('scroll', () => list.querySelectorAll('.menu-subtoggle[aria-expanded="true"]').forEach((t) => placeSub(t, t.nextElementSibling)), {passive: true});
    list.addEventListener('keydown', (e) => {
      const ul = document.activeElement.closest('ul.menu-list');
      const its = items$(ul); const at = its.indexOf(document.activeElement);
      if (e.key === 'ArrowDown') { e.preventDefault(); its[(at + 1) % its.length]?.focus(); }
      else if (e.key === 'ArrowUp') { e.preventDefault(); its[(at - 1 + its.length) % its.length]?.focus(); }
      else if (e.key === 'Escape') { e.preventDefault(); closeMenus(); btn.focus(); }
      else if ((e.key === 'ArrowRight' || e.key === 'ArrowLeft') && ul === list) { e.preventDefault(); btn.dispatchEvent(new KeyboardEvent('keydown', {key: e.key})); }
      else if (e.key === 'Tab') closeMenus();
    });
    tops.push(btn);
    return h('li', {class: 'menu', role: 'none'}, btn, list);
  }));
  return bar;
}

let searchKeys = null;
// Global search in the top bar: Ctrl+K or "/" focuses it; arrows and Enter pick a result.
function searchBox() {
  const box = input({type: 'search', class: 'gsearch-input', placeholder: 'Ieškoti (Ctrl+K): sąskaita, kontrahentas, suma…', 'aria-label': 'Paieška visoje sistemoje', autocomplete: 'off'});
  const list = h('ul', {class: 'gsearch-list', role: 'listbox', hidden: true});
  let items = [], active = -1, seq = 0;
  const close = () => { list.hidden = true; active = -1; };
  const go = (r) => { close(); box.value = ''; location.hash = r.link; };
  const draw = () => {
    clear(list, items.length ? items.map((r, i) => h('li', {role: 'option', class: ['gsearch-item', i === active && 'active'], 'aria-selected': String(i === active), onmousedown: (e) => { e.preventDefault(); go(r); }},
      h('span', {class: 'gsearch-type'}, r.type), h('strong', null, r.label), r.detail ? h('span', {class: 'gsearch-detail'}, r.detail) : null)) : h('li', {class: 'gsearch-empty'}, 'Nieko nerasta.'));
    list.hidden = false;
  };
  box.addEventListener('input', debounce(async () => {
    const q = box.value.trim(), my = ++seq;
    if (q.length < 2) return close();
    try { const r = await get(`/api/search?q=${encodeURIComponent(q)}`); if (my !== seq) return; items = r.results; active = items.length ? 0 : -1; draw(); } catch { close(); }
  }, 250));
  box.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') { close(); box.blur(); }
    else if (e.key === 'ArrowDown' && items.length) { e.preventDefault(); active = (active + 1) % items.length; draw(); }
    else if (e.key === 'ArrowUp' && items.length) { e.preventDefault(); active = (active - 1 + items.length) % items.length; draw(); }
    else if (e.key === 'Enter' && items[active]) { e.preventDefault(); go(items[active]); }
  });
  box.addEventListener('blur', () => setTimeout(close, 150));
  if (!searchKeys) document.addEventListener('keydown', (e) => searchKeys?.(e));
  searchKeys = (e) => {
    const typing = /^(INPUT|TEXTAREA|SELECT)$/.test(document.activeElement?.tagName || '') || document.activeElement?.isContentEditable;
    if (((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'k') || (e.key === '/' && !typing)) { e.preventDefault(); box.focus(); box.select(); }
  };
  return h('div', {class: 'gsearch'}, box, list);
}

function shell() {
  const toggle = h('button', {class: 'nav-toggle', 'aria-expanded': 'false', 'aria-controls': 'menubar', onclick: () => { const open = document.body.classList.toggle('nav-open'); toggle.setAttribute('aria-expanded', String(open)); }}, '☰ Meniu');
  main = h('main', {id: 'main', tabindex: '-1'});
  menubar = h('nav', {id: 'menubar', class: 'menubar-wrap'}, menuBar());
  const toolbar = h('div', {class: 'toolbar', role: 'toolbar', 'aria-label': 'Greiti veiksmai'},
    TOOLBAR.filter((t) => !t[2] || can(state.user, t[2])).map(([label, path]) => h('a', {class: 'tool', href: `#/${path}`}, label)));
  clear(root,
    h('a', {class: 'skip', href: '#main', onclick: (e) => { e.preventDefault(); main.focus(); }}, 'Pereiti prie turinio'),
    h('header', {class: 'topbar'}, toggle, h('a', {class: 'brand', href: '#/apzvalga'}, 'Apskaita', ENV_LABEL ? h('span', {class: 'env-badge', title: 'Atskira testinė aplinka su savo duomenimis'}, `Testinė aplinka: ${ENV_LABEL}`) : null, !ACCOUNTS && state.company?.name ? h('span', {class: 'brand-company'}, state.company.name) : null),
      ACCOUNTS ? companySwitch() : null,
      searchBox(),
      h('div', {class: 'userbox'}, h('span', null, `${state.user.name || state.user.email} · ${{admin: 'Administratorius', accountant: 'Buhalteris', readonly: 'Tik skaitymas'}[state.user.role]}`),
        h('button', {class: 'btn btn-small', onclick: logout}, 'Atsijungti'))),
    menubar, toolbar, main);
}
document.addEventListener('click', (e) => { if (menubar && !menubar.contains(e.target)) closeMenus(); });
// Open drop-downs are placed for the current window; on resize or page scroll they would be out of place.
window.addEventListener('resize', () => closeMenus());
window.addEventListener('scroll', () => closeMenus(), {passive: true});

async function logout() {
  if (ACCOUNTS) { await api('POST', '/api/account/logout', {}, {root: true}).catch(() => {}); try { localStorage.removeItem('apskaita:last-company'); } catch { /* ignore */ } location.href = '/'; return; }
  await post('/api/logout').catch(() => {}); location.hash = ''; location.reload();
}

/** With accounts: back to the portal to sign in (and then here again), or to the list when this company is not the user's. */
function toPortal(signIn) { location.href = signIn ? `/?next=${encodeURIComponent(`${BASE}/${location.hash}`)}` : '/#imones'; }

/**
 * The company's name in the top bar opens the list of the user's companies: one click (or typing a few letters and
 * Enter) moves to another company, on the same section of the program.
 */
function companySwitch() {
  const wrap = h('div', {class: 'co-switch'});
  const btn = h('button', {type: 'button', 'aria-haspopup': 'true', 'aria-expanded': 'false', title: 'Pereiti į kitą įmonę (Alt+I)'}, `${state.company?.name || 'Įmonė'} ▾`);
  let menu = null;
  const close = () => { menu?.remove(); menu = null; btn.setAttribute('aria-expanded', 'false'); };
  const openMenu = async () => {
    if (menu) return close();
    const list = (await api('GET', '/api/account/me', undefined, {root: true})).companies;
    const section = (location.hash.split('?')[0].split('/')[1] || '');   // the same section in the other company
    const here = list.find((c) => c.url === `${BASE}/`);
    const filter = input({type: 'search', placeholder: 'Ieškoti įmonės…', 'aria-label': 'Ieškoti įmonės'});
    const items = h('div');
    const draw = () => {
      const q = filter.value.trim().toLowerCase();
      const shown = list.filter((c) => c !== here && (!q || c.name.toLowerCase().includes(q)));
      clear(items, shown.map((c) => h('a', {href: `${c.url}${section ? `#/${section}` : ''}`, onclick: () => { try { localStorage.setItem('apskaita:last-company', c.slug); } catch { /* ignore */ } }}, c.name)),
        !shown.length ? h('span', {class: 'hint'}, q ? 'Nerasta.' : 'Kitų įmonių dar neturite.') : null);
    };
    filter.addEventListener('input', draw);
    filter.addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); items.querySelector('a')?.click(); } if (e.key === 'Escape') close(); });
    menu = h('div', {class: 'co-menu', role: 'menu'}, here ? h('span', {class: 'co-current'}, `✓ ${here.name}`) : null, list.length > 6 ? filter : null, items, h('hr'),
      h('a', {href: '/#imones'}, 'Visos įmonės ir nariai'), h('a', {href: '/#nauja'}, '+ Nauja įmonė'));
    draw();
    wrap.append(menu); btn.setAttribute('aria-expanded', 'true');
    (list.length > 6 ? filter : menu.querySelector('a'))?.focus();
  };
  btn.onclick = () => guard(openMenu);
  document.addEventListener('click', (e) => { if (menu && !wrap.contains(e.target)) close(); });
  document.addEventListener('keydown', (e) => { if (e.altKey && (e.key === 'i' || e.key === 'I' || e.key === 'į')) { e.preventDefault(); guard(openMenu); } else if (e.key === 'Escape' && menu) close(); });
  wrap.append(btn);
  return wrap;
}

function loginView(message) {
  const email = input({type: 'email', autocomplete: 'username', required: true});
  const pass = input({type: 'password', autocomplete: 'current-password', required: true});
  const err = h('p', {class: 'form-error', role: 'alert'}, message || '');
  clear(root, h('main', {class: 'login'}, h('form', {class: 'card login-card', onsubmit: async (e) => {
    e.preventDefault();
    try {
      const r = await post('/api/login', {email: email.value, password: pass.value});
      setCsrf(r.csrf);
      await boot();
    } catch (x) { err.textContent = x.message; }
  }}, h('h1', null, 'Apskaita'), h('p', {class: 'muted'}, 'Prisijunkite prie apskaitos sistemos.'), field('El. paštas', email), field('Slaptažodis', pass), err, h('button', {class: 'btn btn-primary btn-block'}, 'Prisijungti'))));
  email.focus();
}

export function navigate(path) { location.hash = `#/${path}`; }

let routeSeq = 0;
async function route() {
  if (!state.user) return;
  const [key, ...rest] = (location.hash.replace(/^#\/?/, '').split('?')[0] || 'apzvalga').split('/');
  if (!state.company?.onboarding_done && can(state.user, 'settings') && key !== 'pradzia') { location.hash = '#/pradzia'; return; }
  const here = [key, ...rest].join('/');
  menubar?.querySelectorAll('.menu').forEach((m) => {
    let best = '';
    m.querySelectorAll('a[data-path]').forEach((a) => { const p = a.dataset.path; if ((here === p || here.startsWith(p + '/')) && p.length > best.length) best = p; });
    m.classList.toggle('current', !!best);
    m.querySelectorAll('a[data-path]').forEach((a) => a.setAttribute('aria-current', a.dataset.path === best ? 'page' : 'false'));
  });
  closeMenus();
  document.body.classList.remove('nav-open');
  main.onkeydown = null; // page-specific shortcuts (e.g. Ctrl+Enter in the review) never outlive their page
  clear(main, h('div', {class: 'loading'}, 'Kraunama…'));
  const my = ++routeSeq;
  try {
    if (key === 'pradzia') return onboarding();
    const entry = PAGES[key];
    if (!entry) { clear(main, pageHeader('Puslapis nerastas')); return; }
    // Each navigation renders into its own container: a slow page that finishes after the user has moved on
    // must not overwrite the newer page.
    const mod = await entry[1]();
    const view = h('div', {class: 'view'});
    const loading = main.firstChild;
    main.append(view); view.hidden = true;
    await mod.render(view, rest, state);
    if (my !== routeSeq) { view.remove(); return; }
    loading?.remove(); view.hidden = false;
    document.title = `${entry[0]} – Apskaita${ENV_LABEL ? ` (${ENV_LABEL})` : ''}`;
  } catch (e) {
    if (e.status === 401) return;
    showError(e);
    if (my === routeSeq) clear(main, pageHeader('Klaida'), h('p', null, e.message));
  }
}

// ---------------------------------------------------------------- onboarding
async function onboarding() {
  const company = await get('/api/settings/company');
  const series = await get('/api/series');
  const accounts = await get('/api/bank/accounts');
  let step = 0;
  const f = {
    name: input({value: company.name, required: true}), legal_form: input({value: company.legal_form, placeholder: 'UAB, MB, IĮ…'}), company_code: input({value: company.company_code, inputmode: 'numeric'}),
    address: input({value: company.address}), email: input({value: company.email, type: 'email'}), phone: input({value: company.phone}),
    vat_registered: h('input', {type: 'checkbox', checked: company.vat_registered}), vat_code: input({value: company.vat_code, placeholder: 'LT…'}), vat_registered_from: input({type: 'date', value: company.vat_registered_from || ''}),
    asset_threshold: input({value: company.asset_threshold, inputmode: 'decimal'}),
  };
  const seriesInputs = series.map((s) => ({code: s.code, doc_type: s.doc_type, padding: s.padding, description: s.description, next: input({value: s.next_number, inputmode: 'numeric', 'aria-label': `${s.code} kitas numeris`})}));
  const iban = input({placeholder: 'LT…'}), bankName = input({placeholder: 'Banko pavadinimas'});
  const steps = [
    ['Įmonė', () => h('div', null, h('div', {class: 'actions-left'}, rekvizitaiButton(f), h('span', {class: 'hint'}, ' – nukopijuokite savo įmonės puslapį iš rekvizitai.lt, ir laukai užsipildys')), h('div', {class: 'form-grid'}, field('Pavadinimas', f.name), field('Teisinė forma', f.legal_form), field('Įmonės kodas', f.company_code, '7–9 skaitmenys'), field('Adresas', f.address), field('El. paštas', f.email), field('Telefonas', f.phone)))],
    ['PVM', () => h('div', {class: 'form-grid'}, h('label', {class: 'check'}, f.vat_registered, ' Įmonė yra PVM mokėtoja'), field('PVM mokėtojo kodas', f.vat_code), field('PVM mokėtoja nuo', f.vat_registered_from),
      h('p', {class: 'hint'}, 'PVM tarifai ir kodai pagal VMI PVM klasifikatorių (galioja nuo 2026-01-01). Taikymą turi patikrinti buhalteris – žr. Nustatymai → PVM kodai.'))],
    ['Sąskaitos', () => h('div', null, h('p', null, 'Įdiegtas pradinis supaprastintas sąskaitų planas ir kontavimo susiejimai (pirkėjų/tiekėjų skolos, PVM, bankas, avansai, mokesčiai). Juos galite keisti Nustatymuose.'),
      field('Ilgalaikio turto vertės riba (EUR be PVM)', f.asset_threshold, 'Pagal įmonės apskaitos politiką. Brangesnė įranga siūloma kaip ilgalaikis turtas.'))],
    ['Numeracija', () => h('div', null, h('p', null, 'Pardavimo sąskaitų serijos. Numeris suteikiamas tik patvirtinant sąskaitą ir yra unikalus.'),
      ...seriesInputs.map((s) => field(`${s.code} – ${s.description} (kitas numeris)`, s.next)))],
    ['Bankas', () => h('div', null, accounts.length ? h('p', null, `Banko sąskaitos: ${accounts.map((a) => a.iban).join(', ')}`) : h('p', null, 'Pridėkite pagrindinę banko sąskaitą (galima ir vėliau).'), h('div', {class: 'form-grid'}, field('IBAN', iban), field('Bankas', bankName)))],
    ['Parduotuvės', () => h('div', null, h('p', null, 'Saleor ir OpenCart parduotuves prijungsite skiltyje „Integracijos“. Ten nurodysite, ar sąskaitas išrašo ši programa, ar jos importuojamos iš parduotuvės (kad nebūtų dvigubo išrašymo).'))],
  ];
  const body = h('div');
  const nav = h('div', {class: 'actions'});
  const save = async () => {
    await put('/api/settings/company', {name: f.name.value, legal_form: f.legal_form.value, company_code: f.company_code.value, address: f.address.value, email: f.email.value, phone: f.phone.value,
      vat_registered: f.vat_registered.checked, vat_code: f.vat_code.value, vat_registered_from: f.vat_registered_from.value || null, asset_threshold: f.asset_threshold.value});
  };
  const draw = () => {
    clear(body, h('ol', {class: 'steps'}, steps.map(([t], i) => h('li', {class: i === step ? 'current' : i < step ? 'done' : '', 'aria-current': i === step ? 'step' : null}, t))), section(steps[step][0], steps[step][1]()));
    clear(nav,
      step > 0 ? h('button', {class: 'btn', onclick: () => { step--; draw(); }}, '‹ Atgal') : null,
      step < steps.length - 1 ? h('button', {class: 'btn btn-primary', onclick: () => guard(async () => { if (step <= 2) await save(); if (step === 3) for (const s of seriesInputs) await post('/api/series', {code: s.code, doc_type: s.doc_type, padding: s.padding, description: s.description, next_number: s.next.value}); if (step === 4 && iban.value) await post('/api/bank/accounts', {iban: iban.value, name: 'Pagrindinė', bank_name: bankName.value}); step++; draw(); })}, 'Toliau ›')
        : h('button', {class: 'btn btn-primary', onclick: () => guard(async () => { await save(); await put('/api/settings/company', {...(await get('/api/settings/company')), onboarding_done: true}); state.company = (await get('/api/me')).company; toast('Nustatymai išsaugoti.', 'ok'); location.hash = '#/apzvalga'; })}, 'Baigti'));
  };
  clear(main, pageHeader('Pradiniai nustatymai'), body, nav);
  draw();
}

// boot() handles a 401 itself; the 'unauthenticated' event raised by the same request must not start a second boot.
let booting = false;
async function boot() {
  booting = true;
  try {
    const me = await get('/api/me');
    booting = false; // from here on a 401 (expired session) is handled by the 'unauthenticated' listener
    state.user = me.user; state.company = me.company; setCsrf(me.csrf);
    if (ACCOUNTS) { try { localStorage.setItem('apskaita:last-company', BASE.split('/').pop()); } catch { /* ignore */ } }
    shell();
    window.onhashchange = route;
    await route();
  } catch (e) {
    if (ACCOUNTS) return toPortal(e.status === 401);
    if (e.status !== 401) return loginView(e.message);
    if (await openLogin()) { booting = false; return boot(); }
    loginView();
  } finally { booting = false; }
}

// Test deployments with OPEN_ACCESS=true: sign in automatically, no password.
let openLogins = 0;
async function openLogin() {
  if (++openLogins > 3) return false; // cookie not kept by the browser: fall back to the login form
  try {
    if (!(await get('/api/bootstrap-status')).openAccess) return false;
    setCsrf((await post('/api/open-login')).csrf);
    return true;
  } catch { return false; }
}
window.addEventListener('unauthenticated', async () => {
  if (booting) return;
  if (ACCOUNTS) return toPortal(true);
  state.user = null;
  if (await openLogin()) return boot();
  loginView('Sesija baigėsi – prisijunkite iš naujo.');
});
boot();
