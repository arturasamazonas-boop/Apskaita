// The page where a person approves a connection of an AI assistant (the MCP connector) to their account.
import {h, clear, api, setCsrf} from './core.mjs';

const root = document.getElementById('app');
const request = Object.fromEntries(new URLSearchParams(location.search));
const ROLE = {admin: 'administratorius', accountant: 'buhalteris', readonly: 'tik peržiūra'};
const card = (...kids) => clear(root, h('main', {class: 'login'}, h('div', {class: 'card login-card'}, h('h1', null, 'Apskaita'), kids)));

async function decide(allow, buttons, err) {
  buttons.forEach((b) => { b.disabled = true; });
  try {
    const r = await api('POST', '/api/account/oauth/approve', {request, allow}, {root: true});
    card(h('p', null, allow ? 'Patvirtinta. Grįžtama į programą, kuri prašė prieigos…' : 'Atsisakyta. Grįžtama…'));
    location.href = r.redirect;
  } catch (e) { err.textContent = e.message; buttons.forEach((b) => { b.disabled = false; }); }
}

(async () => {
  let me;
  try { me = await api('GET', '/api/account/me', undefined, {root: true}); } catch {
    // Not signed in: sign in first (the e-mail code) and come back to this very request.
    location.replace(`/?next=${encodeURIComponent(location.pathname + location.search)}`);
    return;
  }
  setCsrf(me.csrf);
  let r;
  try { r = await api('GET', `/api/account/oauth/request${location.search}`, undefined, {root: true}); } catch (e) {
    card(h('p', {class: 'form-error', role: 'alert'}, e.message), h('p', {class: 'muted'}, 'Uždarykite šį langą ir pabandykite prijungti iš naujo.'));
    return;
  }
  const err = h('p', {class: 'form-error', role: 'alert'});
  const yes = h('button', {class: 'btn btn-primary btn-block'}, 'Leisti'), no = h('button', {class: 'btn btn-block'}, 'Atsisakyti');
  yes.onclick = () => decide(true, [yes, no], err); no.onclick = () => decide(false, [yes, no], err);
  card(
    h('h2', null, `Leisti „${r.client}“ dirbti su jūsų įmonėmis?`),
    h('p', null, 'Prisijungta kaip ', h('strong', null, r.user.email), '.'),
    h('p', {class: 'muted'}, 'Programa galės jūsų vardu ir su jūsų teisėmis:'),
    h('ul', {class: 'oauth-list'}, h('li', null, 'matyti jūsų įmones, jų rekvizitus ir duomenis;'), h('li', null, 'įkelti banko išrašus ir kurti sąskaitų juodraščius;'),
      h('li', null, h('strong', null, 'vesti apskaitą iki didžiosios knygos:'), ' tvirtinti juodraščius, sudengti banko operacijas, registruoti ir atšaukti įrašus – ten, kur tai leidžia jūsų teisės įmonėje;'),
      h('li', null, 'kiekvienas jos įrašas programoje pažymimas žyma „AI jungtis“ ir gali būti atšauktas.')),
    r.companies.length ? h('p', {class: 'muted'}, 'Įmonės: ', r.companies.map((c) => `${c.name} (${ROLE[c.role]})`).join(', '), '.') : h('p', {class: 'muted'}, 'Įmonių dar neturite.'),
    h('p', {class: 'hint'}, 'Patvirtinus grįšite į ', h('strong', null, r.host), r.loopback ? ' – tai programa šiame kompiuteryje. Tvirtinkite tik tada, jei prijungimą ką tik pradėjote pats.' : '.',
      ' Jungtį bet kada nutrauksite Apskaitoje: „Jūsų įmonės“ → „AI jungtis“.'),
    !r.known && !r.loopback ? h('p', {class: 'form-error', role: 'alert'}, `Dėmesio: grįžimo adresas ${r.host} nėra Claude (claude.ai). Pavadinimą „${r.client}“ programa pasirinko pati. Leiskite tik tada, jei šią programą žinote ir prijungimą pradėjote pats.`) : null,
    err, yes, no);
})();
