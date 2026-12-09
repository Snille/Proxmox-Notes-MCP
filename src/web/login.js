// The login page for the access key (ACCESS_KEY). The server answers with an HttpOnly session
// cookie, so this script never keeps the key.
import { applyTranslations, setLanguage, t } from './i18n.js';

const stored = name => {
  try { return localStorage.getItem(`proxmox-notes.${name}`) ?? ''; } catch { return ''; }
};
// The app's own choice, or the default it remembered, or the browser's language.
setLanguage(stored('language') || stored('defaultLanguage') || (navigator.language?.startsWith('sv') ? 'sv' : 'en'));
applyTranslations(document);

const form = document.getElementById('loginForm');
const input = document.getElementById('accessKey');
const error = document.getElementById('loginError');
const button = document.getElementById('btnLogin');

const status = await fetch('/api/auth/status').then(r => r.json()).catch(() => null);
if (status && (!status.required || status.signedIn)) location.replace('/');

form.addEventListener('submit', async event => {
  event.preventDefault();
  button.disabled = true;
  error.hidden = true;
  try {
    const response = await fetch('/api/auth/login', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ key: input.value })
    });
    if (response.ok) {
      location.replace('/');
      return;
    }
    error.textContent = response.status === 429 ? t('login.tooMany') : response.status === 401 ? t('login.wrong') : t('login.failed', { status: response.status });
  } catch (failure) {
    error.textContent = t('service.down', { error: failure.message });
  }
  error.hidden = false;
  button.disabled = false;
  input.select();
});
