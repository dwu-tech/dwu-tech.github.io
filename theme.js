/* Dark-mode & accent color controls. Runs in <head> to avoid a flash.
   Persists choices in localStorage; defaults theme to system preference. */
(function () {
  var root = document.documentElement;

  function getStore(k) {
    try { return localStorage.getItem(k); } catch (e) { return null; }
  }
  function setStore(k, v) {
    try { localStorage.setItem(k, v); } catch (e) {}
  }

  function systemDark() {
    return window.matchMedia && window.matchMedia('(prefers-color-scheme: dark)').matches;
  }
  function current() {
    var s = getStore('theme');
    return (s === 'dark' || s === 'light') ? s : (systemDark() ? 'dark' : 'light');
  }
  function apply(t) { root.setAttribute('data-theme', t); }
  function updateBtn() {
    var b = document.getElementById('theme-toggle');
    if (b) {
      var dark = current() === 'dark';
      b.textContent = dark ? '\u2600\uFE0F' : '\uD83C\uDF19'; // ☀️ / 🌙
      b.setAttribute('aria-label', dark ? 'Switch to light mode' : 'Switch to dark mode');
      b.setAttribute('title', dark ? 'Light mode' : 'Dark mode');
    }
  }

  apply(current()); // set before first paint

  window.toggleTheme = function () {
    var t = current() === 'dark' ? 'light' : 'dark';
    setStore('theme', t);
    apply(t);
    updateBtn();
  };

  /* ---- accent color theme ---- */
  function currentAccent() { return getStore('accent') || 'default'; }
  function applyAccent(a) {
    if (a && a !== 'default') root.setAttribute('data-accent', a);
    else root.removeAttribute('data-accent');
  }
  function updateSwatches() {
    var a = currentAccent();
    var els = document.querySelectorAll('.swatch');
    for (var i = 0; i < els.length; i++) {
      els[i].classList.toggle('active', els[i].getAttribute('data-accent') === a);
    }
  }
  function closeAccentMenu() {
    var menu = document.getElementById('accent-menu');
    var btn = document.getElementById('accent-btn');
    if (menu) menu.classList.add('hidden');
    if (btn) btn.setAttribute('aria-expanded', 'false');
  }
  window.setAccent = function (a) {
    setStore('accent', a);
    applyAccent(a);
    updateSwatches();
    closeAccentMenu();
  };

  applyAccent(currentAccent()); // set before first paint

  document.addEventListener('DOMContentLoaded', function () {
    updateBtn();
    updateSwatches();
    var btn = document.getElementById('accent-btn');
    var menu = document.getElementById('accent-menu');
    if (btn && menu) {
      btn.addEventListener('click', function (e) {
        e.stopPropagation();
        var open = menu.classList.toggle('hidden') === false;
        btn.setAttribute('aria-expanded', String(open));
      });
      menu.addEventListener('click', function (e) { e.stopPropagation(); });
      document.addEventListener('click', closeAccentMenu);
      document.addEventListener('keydown', function (e) {
        if (e.key === 'Escape') closeAccentMenu();
      });
    }
  });
})();
