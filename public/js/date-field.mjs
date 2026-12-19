// A date field that always reads year-month-day (2026-03-10), whatever language the browser is set to. A native
// <input type="date"> shows the date in the browser's own order (month/day/year in an English browser) and lets a
// six-digit year be typed; here the field is a text field with the ISO date in it, so code reads and sets .value
// exactly as before. The calendar is still the browser's own: the icon at the right (or Alt+↓) opens it.
export const DATE_HINT = 'MMMM-MM-DD';
const ISO = /^(\d{4})-(\d{2})-(\d{2})$/;
const real = (v) => { const m = ISO.exec(v); if (!m) return false; const d = new Date(Date.UTC(+m[1], +m[2] - 1, +m[3])); return +m[1] >= 1000 && d.getUTCMonth() === +m[2] - 1 && d.getUTCDate() === +m[3]; };

let picker = null;
function openPicker(input) {
  if (input.disabled || input.readOnly) return;
  if (!picker) {
    picker = document.createElement('input');
    picker.type = 'date'; picker.max = '9999-12-31'; picker.tabIndex = -1; picker.className = 'date-picker-proxy';
    picker.setAttribute('aria-hidden', 'true');
    document.body.append(picker);
  }
  // The proxy sits where the field is, so that the calendar opens beside it.
  const r = input.getBoundingClientRect();
  Object.assign(picker.style, {position: 'fixed', left: `${r.left}px`, top: `${r.top}px`, width: `${r.width}px`, height: `${r.height}px`, opacity: '0', pointerEvents: 'none', border: '0', padding: '0', margin: '0'});
  picker.min = input.getAttribute('min') || ''; picker.max = input.getAttribute('max') || '9999-12-31';
  picker.value = real(input.value) ? input.value : '';
  picker.onchange = () => {
    if (!picker.value) return;
    input.value = picker.value; check(input);
    input.dispatchEvent(new Event('input', {bubbles: true})); input.dispatchEvent(new Event('change', {bubbles: true}));
    input.focus();
  };
  try { picker.showPicker(); } catch { /* no calendar in this browser: the date is typed */ }
}

function check(input) {
  const v = input.value.trim(), min = input.getAttribute('min'), max = input.getAttribute('max');
  const bad = v !== '' && (!real(v) || (min && v < min) || (max && v > max));
  input.setCustomValidity(bad ? `Data rašoma taip: ${DATE_HINT}, pvz. 2026-03-10.` : '');
  input.classList.toggle('date-bad', !!bad);
}

/** Turns an <input> into the year-month-day date field. Returns the same element. */
export function dateField(input) {
  const value = input.value;
  input.type = 'text'; input.value = value;
  input.classList.add('date-input');
  input.inputMode = 'numeric'; input.maxLength = 10; input.autocomplete = 'off'; input.spellcheck = false;
  if (!input.placeholder) input.placeholder = DATE_HINT;
  if (!input.title) input.title = 'Metai-mėnuo-diena. Kalendorius – piktograma dešinėje arba Alt+↓';
  input.addEventListener('input', (e) => {
    const v = input.value;
    // While typing at the end, the dashes come by themselves ("20260310" → "2026-03-10"); dots and slashes become dashes.
    if (!String(e.inputType || '').startsWith('delete') && input.selectionStart === v.length && /^\d{1,4}([./-]?\d{0,2}([./-]?\d{0,2})?)?$/.test(v)) {
      const m = /^(\d{4})[./-]?(\d{0,2})[./-]?(\d{0,2})$/.exec(v);
      if (m) { const out = m[1] + (m[2] || /\d{4}[./-]/.test(v) ? '-' + m[2] : '') + (m[3] || (m[2].length === 2 && /\d{2}[./-]$/.test(v)) ? '-' + m[3] : ''); if (out !== v && out.replace(/-/g, '').length === v.replace(/[./-]/g, '').length) input.value = /^\d{6}$/.test(v) ? `${m[1]}-${m[2]}-` : out; }
    }
    if (real(input.value) || input.value === '') check(input); else { input.setCustomValidity(''); input.classList.remove('date-bad'); }
  });
  input.addEventListener('blur', () => check(input));
  input.addEventListener('click', (e) => { if (e.offsetX > input.clientWidth - 34) openPicker(input); });
  input.addEventListener('keydown', (e) => { if (e.altKey && e.key === 'ArrowDown') { e.preventDefault(); openPicker(input); } });
  return input;
}
