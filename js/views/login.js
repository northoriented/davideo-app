/*
 * DAVidéo 3 — vue Connexion à kDrive (WebDAV d'Infomaniak) : ID du kDrive, e-mail du compte
 * Infomaniak, mot de passe d'application, dossier de départ facultatif. Les identifiants sont
 * vérifiés auprès du kDrive puis gardés sur cet appareil ; ils ne sont envoyés qu'au kDrive.
 */

import { h, icon, navBar, banner } from '../ui.js';
import { currentSession, connected, buildSettings, login } from '../drive.js';

const { segments, safeDecode } = self.DAV;

/** ID du kDrive saisi, ou extrait d'une adresse collée (…/drive/1234567/… ou https://1234567.connect.kdrive…). */
export function parseDriveId(value) {
  const v = String(value || '').trim();
  if (/^\d+$/.test(v)) return v;
  const m = /\/drive\/(\d+)(?:[/?#]|$)/.exec(v) || /^(?:https?:\/\/)?(\d+)\.connect\.kdrive\.infomaniak\.com/i.exec(v);
  return m ? m[1] : v;
}

export function renderLogin(ctx) {
  const session = currentSession();
  const refused = !!session && !connected();
  const saved = ctx.settings || {}; // réglages enregistrés (gardés après une déconnexion, sans mot de passe)
  const returnTo = () => {
    let hash = '';
    try { hash = sessionStorage.getItem('davideo3.login.return') || ''; sessionStorage.removeItem('davideo3.login.return'); } catch (_) { /* rien */ }
    return /^#\/(browse|play|downloads|settings)\b/.test(hash) ? hash : '#/browse/';
  };

  const field = (label, input, help) => h('label', { class: 'field' },
    h('span', { class: 'field-label' }, label), input, help ? h('span', { class: 'field-hint' }, help) : null);
  const driveId = h('input', {
    type: 'text', name: 'drive-id', inputmode: 'numeric', autocomplete: 'off', autocorrect: 'off', autocapitalize: 'off',
    spellcheck: 'false', placeholder: '1234567', value: saved.driveId || '',
  });
  const email = h('input', {
    type: 'email', name: 'username', autocomplete: 'username', autocapitalize: 'off', autocorrect: 'off',
    spellcheck: 'false', inputmode: 'email', placeholder: 'vous@exemple.ch', value: saved.username || '',
  });
  const password = h('input', { type: 'password', name: 'password', autocomplete: 'current-password', placeholder: 'Obligatoire' });
  const rootValue = saved.url && saved.driveId
    ? segments(new URL(saved.url).pathname).map(safeDecode).join('/')
    : '';
  const root = h('input', {
    type: 'text', name: 'root', autocomplete: 'off', autocorrect: 'off', autocapitalize: 'off', spellcheck: 'false',
    placeholder: 'Tout le kDrive', value: rootValue,
  });
  driveId.addEventListener('change', () => { driveId.value = parseDriveId(driveId.value); });

  const status = h('div', { class: 'form-status', 'aria-live': 'polite' });
  const submit = h('button', { class: 'btn primary wide login-start', type: 'submit' }, session ? 'Se reconnecter' : 'Se connecter');
  const form = h('form', { class: 'sheet-form login-form', novalidate: true },
    h('div', { class: 'list form' },
      field('ID du kDrive', driveId, 'Le nombre qui suit « /drive/ » dans l’adresse de kDrive sur le Web (vous pouvez coller l’adresse).'),
      field('E-mail du compte Infomaniak', email),
      field('Mot de passe', password, 'De préférence un mot de passe d’application créé pour DAVidéo (obligatoire si la double authentification est active) : il se retire à tout moment sans toucher à votre compte.'),
      field('Dossier de départ (facultatif)', root, 'Ex. « Vidéos » ou « Médias/Films ». Vide : tout le kDrive.')),
    status, submit);

  form.addEventListener('submit', async (e) => {
    e.preventDefault();
    if (navigator.onLine === false) {
      status.replaceChildren(banner('warn', 'offline', 'Hors ligne : la connexion à kDrive demande le réseau.'));
      return;
    }
    driveId.value = parseDriveId(driveId.value);
    const candidate = buildSettings({ driveId: driveId.value, email: email.value, password: password.value, root: root.value });
    submit.disabled = true;
    submit.textContent = 'Vérification…';
    status.replaceChildren();
    try {
      await login(candidate);
      await ctx.saveSettings(currentSession());
      password.value = '';
      location.replace(returnTo());
    } catch (err) {
      let message = (err && err.message) || String(err);
      if (err && err.status === -1 && navigator.onLine !== false) message += ' Vérifiez aussi l’ID du kDrive.';
      status.replaceChildren(h('p', { class: 'error-line', role: 'alert' }, icon('alert'), message));
      submit.disabled = false;
      submit.textContent = session ? 'Se reconnecter' : 'Se connecter';
    }
  });

  const back = session || (ctx.dm && ctx.dm.list().length) ? { label: 'Réglages', onClick: () => ctx.back('#/settings') } : null;
  ctx.view.replaceChildren(h('section', { class: 'page login' },
    navBar({ title: session ? 'Connexion à kDrive' : '', back }),
    session ? null : h('div', { class: 'hero' },
      h('img', { src: 'icons/app-3.0.3-512.png', alt: '', class: 'hero-icon' }),
      h('p', { class: 'hero-title' }, 'Vos vidéos kDrive'),
      h('p', { class: 'hero-text' }, 'Parcourez vos dossiers, regardez en streaming et téléchargez pour regarder hors ligne.')),
    ctx.env.secure ? null : h('div', { class: 'section' }, banner('warn', 'alert',
      'Cette page n’est pas servie en HTTPS : Safari désactive alors le service worker, indispensable à la lecture et au mode hors ligne.')),
    h('div', { class: 'section' },
      refused ? banner('warn', 'alert', 'kDrive refuse le mot de passe enregistré (retiré ou changé) : saisissez-le à nouveau.') : null,
      form,
      h('p', { class: 'help' }, 'DAVidéo lit votre kDrive par WebDAV. L’e-mail et le mot de passe restent sur cet appareil et ne sont envoyés qu’à kDrive.'))));
  if (!driveId.value) driveId.focus();
  else if (!password.value) password.focus();
  return null;
}
