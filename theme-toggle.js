// Site-wide dark mode is not implemented yet — this file is kept as the
// reference template for a future full-page dark theme (see the
// ":root.dark-mode" token overrides in styles.css, already written and
// ready to wire back up). For now the toggle button only plays its own
// sun/crescent icon animation locally; it does not change the page.
(function () {
  window.toggleNckuTheme = function () {
    var btn = document.getElementById('theme-toggle');
    if (btn) btn.classList.toggle('icon-preview-dark');
  };
  document.addEventListener('click', function (e) {
    var btn = e.target.closest && e.target.closest('#theme-toggle');
    if (btn) window.toggleNckuTheme();
  });
})();
