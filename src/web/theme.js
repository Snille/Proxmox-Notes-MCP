// Sets <html data-theme> before the page draws, so nothing flashes. The WebUI Kit knows
// dark and light; "system" follows the operating system and changes with it.
// app.js calls ProxmoxNotesTheme.apply() again once the settings are loaded.
(() => {
  const media = matchMedia('(prefers-color-scheme: light)');
  let choice = 'system';
  function apply(value) {
    choice = value || 'system';
    document.documentElement.dataset.theme = choice === 'system' ? (media.matches ? 'light' : 'dark') : choice;
  }
  media.addEventListener('change', () => apply(choice));
  let stored = '';
  try {
    stored = localStorage.getItem('proxmox-notes.theme') || localStorage.getItem('proxmox-notes.defaultTheme') || '';
  } catch { /* storage may be blocked */ }
  apply(stored);
  window.ProxmoxNotesTheme = { apply };
})();
