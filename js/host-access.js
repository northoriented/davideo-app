/*
 * DAVidéo 3 — accès au site qui héberge l'app, seulement s'il demande un mot de passe
 * (ex. app déposée dans un dossier pCloud). Rien à faire pour un hébergement public (GitHub Pages…).
 *
 * iOS doit pouvoir relire sw.js et les fichiers de l'app pour installer une nouvelle version ;
 * sur un site protégé, Safari n'a pas toujours le mot de passe en mémoire (app ouverte depuis
 * l'écran d'accueil). Ces identifiants (« host-auth ») sont gardés à part sur l'appareil et ne
 * servent qu'aux fichiers de l'app, sur son propre site. Ceux du kDrive ne partent que vers kDrive.
 */

import { h, icon } from './ui.js';

const { basicAuth, getHostAuth, setHostAuth } = self.DAV;

let saved = null;

/** Lit les identifiants d'hébergement enregistrés (au démarrage). */
export async function loadHostAuth() {
  saved = await getHostAuth().catch(() => null);
  return saved;
}

/** Identifiants d'hébergement enregistrés, ou null. */
export const hostAuth = () => saved;
export const hasHostPassword = () => !!(saved && saved.username && saved.password);

/**
 * Le site de l'app demande-t-il une identification ? true, false, ou null si on ne sait pas
 * (hors ligne). sw.js n'est jamais servi par le service worker : la réponse vient du site.
 */
export async function hostNeedsAuth() {
  try {
    const res = await fetch('sw.js?probe=' + Date.now(), { method: 'HEAD', credentials: 'omit', cache: 'no-store' });
    return res.status === 401 || res.status === 403;
  } catch (_) {
    return null;
  }
}

/** Vérifie des identifiants auprès du site de l'app. Lève une erreur lisible. */
export async function checkHostPassword(candidate) {
  let res;
  try {
    res = await fetch('sw.js?auth=' + Date.now(), {
      method: 'HEAD', headers: { Authorization: basicAuth(candidate) }, credentials: 'omit', cache: 'no-store',
    });
  } catch (_) {
    throw new Error(navigator.onLine === false ? 'Hors ligne : vérification impossible.' : 'Site de l’app injoignable. Réessayez.');
  }
  if (res.ok) return;
  if (res.status === 401 || res.status === 403) throw new Error('Identifiant ou mot de passe refusé par le site qui héberge l’app.');
  throw new Error(`Vérification impossible (HTTP ${res.status}).`);
}

/** Retire les identifiants d'hébergement de cet appareil. */
export async function forgetHostPassword() {
  await setHostAuth(null);
  saved = null;
}

/**
 * Formulaire identifiant + mot de passe du site de l'app. Après vérification, les enregistre
 * puis appelle onSaved().
 */
export function hostPasswordForm({ onSaved = () => {}, submitLabel = 'Enregistrer' } = {}) {
  const user = h('input', {
    type: 'text', name: 'host-username', autocomplete: 'username', autocapitalize: 'off', autocorrect: 'off',
    spellcheck: 'false', value: (saved && saved.username) || '',
  });
  const pass = h('input', { type: 'password', name: 'host-password', autocomplete: 'current-password' });
  const status = h('div', { class: 'form-status', 'aria-live': 'polite' });
  const submit = h('button', { class: 'btn primary wide', type: 'submit' }, submitLabel);
  const form = h('form', { class: 'sheet-form webdav-form', novalidate: true },
    h('div', { class: 'list form' },
      h('label', { class: 'field' }, h('span', { class: 'field-label' }, 'Identifiant du site (e-mail)'), user),
      h('label', { class: 'field' }, h('span', { class: 'field-label' }, 'Mot de passe du site'), pass)),
    status, submit);
  form.addEventListener('submit', async (e) => {
    e.preventDefault();
    const candidate = { username: user.value.trim(), password: pass.value };
    if (!candidate.username || !candidate.password) {
      status.replaceChildren(errorLine('Saisissez l’identifiant et le mot de passe du site qui héberge l’app.'));
      return;
    }
    submit.disabled = true;
    const label = submit.textContent;
    submit.textContent = 'Vérification…';
    status.replaceChildren();
    try {
      await checkHostPassword(candidate);
      await setHostAuth(candidate);
      saved = candidate;
      pass.value = '';
      onSaved();
    } catch (err) {
      status.replaceChildren(errorLine((err && err.message) || String(err)));
    } finally {
      submit.disabled = false;
      submit.textContent = label;
    }
  });
  return form;
}

const errorLine = (text) => h('p', { class: 'error-line', role: 'alert' }, icon('alert'), text);
