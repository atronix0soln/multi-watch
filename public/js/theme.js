// Light / dark theme. Dark is the default; the person's choice is remembered in
// localStorage 'wp.theme'. A one-line script in each page's <head> applies the stored
// choice before the first paint, so there's no flash.
const root = document.documentElement;
const switches = new Set();

export const isDark = () => root.dataset.theme !== 'light';

function sync() {
  for (const el of switches) el.setAttribute('aria-checked', String(isDark()));
  // Phones colour their browser bar with theme-color; keep it on the page background.
  const meta = document.querySelector('meta[name="theme-color"]');
  const page = getComputedStyle(root).getPropertyValue('--pc-page').trim();
  if (meta && page) meta.content = page;
}

export function setTheme(dark) {
  root.dataset.theme = dark ? 'dark' : 'light';
  try { localStorage.setItem('wp.theme', dark ? 'dark' : 'light'); } catch { /* private mode */ }
  sync();
}

// Wires every <button class="tog tog--theme" data-theme-switch> on the page.
export function bindThemeSwitches(scope = document) {
  for (const el of scope.querySelectorAll('[data-theme-switch]')) {
    if (switches.has(el)) continue;
    switches.add(el);
    el.addEventListener('click', () => setTheme(!isDark()));
  }
  sync();
}
