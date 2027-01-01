/*
 * DAVidéo 3 — amorçage de l'application et routage (#/browse/…, #/play/…, #/downloads, #/settings, #/login).
 * La bibliothèque est sur kDrive (WebDAV, drive.js : ID du kDrive, e-mail, mot de passe d'application).
 * Le site qui héberge l'app est distinct : s'il demande un mot de passe (host-access.js), celui-ci
 * ne sert qu'aux fichiers de l'app, et les identifiants du kDrive ne lui sont jamais envoyés.
 */

import { renderBrowse } from './views/browse.js';
import { renderPlayer } from './views/player.js';
import { renderDownloads } from './views/downloads.js';
import { renderSettings } from './views/settings.js';
import { renderLogin } from './views/login.js';
import { DownloadManager } from './download-manager.js';
import { clearListingCache } from './library.js';
import { onThumbDuration } from './thumbnails.js';
import { rememberDuration } from './durations.js';
import { loadSession, currentSession, forgetSession, onSession } from './drive.js';
import { refreshDownloadButtons, refreshFolderChrome } from './components.js';
import { h, banner, toast } from './ui.js';
import { loadHostAuth, hostAuth, hasHostPassword } from './host-access.js';
import { installPalette, openPalette } from './command-palette.js';
import { loadMetadata } from './metadata.js';
import { loadProgress } from './positions.js';

const DAV = self.DAV;
const PREFS_KEY = 'davideo3.prefs';
const DEFAULT_PREFS = { sort: 'name', autoplay: true, autoNext: true, fullscreen: false, desktopFullscreen: true, thumbs: true, view: 'list', speed: 1, resume: true };

const ua = navigator.userAgent;
const ios = /iP(hone|ad|od)/.test(ua) || (/Macintosh/.test(ua) && navigator.maxTouchPoints > 1);
const env = {
  ios,
  mac: /Macintosh/.test(ua) && !ios,
  standalone: navigator.standalone === true || matchMedia('(display-mode: standalone)').matches,
  secure: window.isSecureContext,
  serviceWorker: 'serviceWorker' in navigator && window.isSecureContext,
};

const ctx = {
  view: document.getElementById('view'),
  env,
  settings: null,
  dm: null,
  swFailed: false,
  swError: '',
  prefs: loadPrefs(),
  video: createVideo(),
  swRegistration: null,

  setPref(key, value) {
    this.prefs[key] = value;
    try { localStorage.setItem(PREFS_KEY, JSON.stringify(this.prefs)); } catch (_) { /* navigation privée */ }
    if (key === 'fullscreen') this.applyVideoPrefs();
  },
  applyVideoPrefs() {
    const inline = !this.prefs.fullscreen;
    this.video.playsInline = inline;
    if (inline) {
      this.video.setAttribute('playsinline', '');
      this.video.setAttribute('webkit-playsinline', '');
    } else {
      this.video.removeAttribute('playsinline');
      this.video.removeAttribute('webkit-playsinline');
    }
  },
  /** Réglages du kDrive enregistrés (après connexion) : le service worker les relit à chaque lecture. */
  async saveSettings(settings) {
    const clean = { ...settings };
    delete clean.invalid;
    await DAV.setSettings(clean);
    this.settings = clean;
    this.requestPersistence();
    this.dm.pump();
  },
  /** Identifiants d'hébergement changés : ils sont transmis à Safari, puis mise à jour recherchée. */
  hostAuthChanged() {
    primed = null;
    primeAuth().then((ok) => { if (ok && this.swRegistration) this.swRegistration.update().catch(() => {}); });
  },
  /** Déconnexion : mot de passe du kDrive oublié (ID et e-mail restent) ; les vidéos téléchargées restent. */
  async logout() {
    await forgetSession();
    await clearListingCache().catch(() => {});
    this.settings = await DAV.getSettings().catch(() => this.settings);
    navigate('#/login', true);
  },
  /** Retour : historique de l'app s'il existe, sinon remplacement par la page parente. */
  back(fallback) {
    if (depth > 0) history.back();
    else navigate(fallback, true);
  },
  restoreScroll() {
    if (!isBackNavigation) return;
    const y = scrollPositions.get(currentHash);
    if (y) window.scrollTo(0, y);
  },
  canPlay(mime) {
    if (!playability.has(mime)) playability.set(mime, this.video.canPlayType(mime) !== '');
    return playability.get(mime);
  },
  /** Attend que le service worker contrôle la page (il sert les vidéos). */
  swReady(timeout = 10000) {
    if (!env.serviceWorker || this.swFailed) {
      return Promise.reject(new Error('Lecture impossible : le service worker n’est pas disponible. Ouvrez DAVidéo en HTTPS (et hors navigation privée).'));
    }
    if (navigator.serviceWorker.controller) return Promise.resolve();
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('Le service worker n’est pas encore actif. Rechargez la page.')), timeout);
      navigator.serviceWorker.addEventListener('controllerchange', () => { clearTimeout(timer); resolve(); }, { once: true });
    });
  },
  /** Dossier de l'app dans la bibliothèque : jamais avec kDrive (l'app est hébergée ailleurs). */
  appRel() { return null; },
  /** État réel du service worker (diagnostic). */
  swStatus() {
    if (!env.serviceWorker) return 'Indisponible (page non sécurisée)';
    if (navigator.serviceWorker.controller) return 'Actif';
    if (this.swFailed) return 'Échec : ' + (this.swError || 'raison inconnue');
    return 'En cours d’activation…';
  },
  swVersion() { return askWorker({ type: 'version' }).then((r) => (r && r.version) || null); },
  clearArtCache() { return askWorker({ type: 'clear-art' }); },
  /**
   * « Rechercher une mise à jour » : vérifie, suit l'installation et dit toujours où on en est.
   * Avant la 2.0.3, une version déjà prête, une installation refusée ou un hébergement muet ne
   * donnaient aucun message. onStep(texte) : étape en cours (ligne des Réglages). Renvoie 'latest', 'ready' ou 'failed'.
   */
  async checkForUpdate(onStep = () => {}) {
    const say = (message, options) => toast(message, { key: 'update', ...options });
    const reg = this.swRegistration;
    try {
      if (!reg) {
        say('Vérification impossible : ' + (this.swFailed ? this.swError : 'le service worker n’est pas encore actif, rechargez la page.'), { duration: 8000 });
        return 'failed';
      }
      if (navigator.onLine === false) {
        say('Pas de connexion à Internet : réessayez une fois en ligne.', { duration: 6000 });
        return 'failed';
      }
      const since = Date.now();
      // Installation déjà en cours (lancée à l'ouverture de l'app) : on la suit, sans la relancer.
      if (!reg.installing) {
        onStep('Recherche…');
        say('Recherche d’une mise à jour…', { duration: 0 });
        let authOk = null;
        try {
          authOk = await primeAuth();
          for (let attempt = 1; ; attempt++) {
            try {
              await withTimeout(reg.update(), updateTimeout(), SILENT);
              break;
            } catch (err) {
              // Erreur passagère de l'hébergement (5xx, réseau) : nouvel essai, comme à l'installation.
              if (attempt >= UPDATE_TRIES || reg.installing || !transientUpdateError(err)) throw err;
              onStep(`Nouvel essai ${attempt + 1}/${UPDATE_TRIES}…`);
              await new Promise((r) => setTimeout(r, 1500 * attempt));
            }
          }
        } catch (err) {
          const raw = String((err && err.message) || err || 'erreur inconnue');
          noteUpdateError('Vérification impossible : ' + raw);
          say('Vérification impossible : ' + explainUpdateError(raw) + '.' + updateHint(authOk, raw), { duration: 12000 });
          return 'failed';
        }
      }
      if (reg.installing) return await followInstall(reg.installing, onStep, since, say);
      DAV.db.del('kv', INSTALL_ERROR_KEY).catch(() => {}); // échec d'avant, dépassé
      if (reg.waiting) {
        offerUpdate(reg.waiting);
        return 'ready';
      }
      const v = await this.swVersion();
      say('Vous utilisez la dernière version' + (v ? ` (${v})` : '') + '.');
      return 'latest';
    } catch (err) {
      say('Vérification impossible : ' + ((err && err.message) || err), { duration: 10000 });
      return 'failed';
    }
  },
  /** État du stockage local : persistance, espace utilisé et quota. */
  async storageInfo() {
    const out = { persisted: null, usage: 0, quota: 0, canPersist: !!(navigator.storage && navigator.storage.persist) };
    try { if (navigator.storage && navigator.storage.persisted) out.persisted = await navigator.storage.persisted(); } catch (_) { /* indisponible */ }
    try {
      if (navigator.storage && navigator.storage.estimate) Object.assign(out, await navigator.storage.estimate());
    } catch (_) { /* indisponible */ }
    return out;
  },
  /** Demande le stockage persistant (accordé par Safari surtout à l'app de l'écran d'accueil). */
  async requestPersistence() {
    if (!navigator.storage || !navigator.storage.persist) return null;
    try {
      if (await navigator.storage.persisted()) return true;
      return await navigator.storage.persist();
    } catch (_) {
      return null;
    }
  },
};

const playability = new Map();

function loadPrefs() {
  let saved = {};
  try { saved = JSON.parse(localStorage.getItem(PREFS_KEY) || '{}') || {}; } catch (_) { /* préférences illisibles */ }
  const prefs = { ...DEFAULT_PREFS };
  for (const key of Object.keys(DEFAULT_PREFS)) if (key in saved) prefs[key] = saved[key]; // pas les clés de DAVidéo 1
  return prefs;
}

function createVideo() {
  const video = document.createElement('video');
  video.controls = true;
  video.preload = 'metadata';
  video.setAttribute('x-webkit-airplay', 'allow');
  video.setAttribute('controlslist', 'nodownload');
  return video;
}

/**
 * Lecture à l'ouverture d'une vidéo. Safari (iPhone, iPad, Mac) ne laisse un élément <video>
 * démarrer avec le son, hors d'un geste de l'utilisateur, qu'une fois cet élément lancé pendant un
 * geste. Or le lecteur démarre la vidéo un instant après le toucher (lecture de la liste du dossier).
 * Au premier toucher, ou à la première touche du clavier, l'élément partagé du lecteur est donc
 * lancé à vide puis aussitôt mis en pause : Safari l'autorise alors pour toute la session.
 */
function unlockVideoOnFirstGesture(video) {
  const types = ['click', 'keydown'];
  const listen = (yes) => {
    for (const type of types) {
      if (yes) document.addEventListener(type, unlock, true);
      else document.removeEventListener(type, unlock, true);
    }
  };
  function unlock(event) {
    if (!event.isTrusted || video.getAttribute('src')) return; // vidéo chargée : son lecteur s'en charge
    listen(false);
    let attempt;
    try { attempt = video.play(); } catch (_) { return; }
    video.pause();
    // Geste non reconnu par le navigateur : on réessaiera au suivant.
    if (attempt && attempt.catch) attempt.catch((err) => { if (err && err.name === 'NotAllowedError') listen(true); });
  }
  listen(true);
}

/**
 * Mémorise les identifiants du site de l'app dans le navigateur (requête XHR authentifiée).
 * Seulement si l'app est hébergée sur un site protégé (ex. dossier pCloud) et que ses identifiants
 * ont été enregistrés (Réglages › Hébergement de l'app) : sw.js et les fichiers de l'app exigent
 * alors une authentification que Safari n'a pas en mémoire quand l'app s'ouvre depuis l'écran
 * d'accueil, et la recherche de mise à jour échouait en 401. Jamais les identifiants du kDrive.
 */
let primed = null;
function primeAuth(timeout = 6000) {
  const auth = hostAuth();
  if (!auth || !auth.username || navigator.onLine === false) return Promise.resolve(false);
  if (primed) return primed;
  primed = new Promise((resolve) => {
    try {
      const xhr = new XMLHttpRequest();
      xhr.open('HEAD', 'manifest.webmanifest?auth=' + Date.now(), true, auth.username, auth.password || '');
      xhr.timeout = timeout;
      xhr.onload = () => resolve(xhr.status >= 200 && xhr.status < 400);
      xhr.onerror = xhr.ontimeout = () => resolve(false);
      xhr.send();
    } catch (_) {
      resolve(false);
    }
  }).then((ok) => {
    if (!ok) primed = null; // nouvel essai à la prochaine occasion
    return ok;
  });
  return primed;
}

function askWorker(message, timeout = 3000, worker = env.serviceWorker && navigator.serviceWorker.controller) {
  if (!worker) return Promise.resolve(null);
  return new Promise((resolve) => {
    const channel = new MessageChannel();
    const timer = setTimeout(() => resolve(null), timeout);
    channel.port1.onmessage = (e) => { clearTimeout(timer); resolve(e.data); };
    try {
      worker.postMessage(message, [channel.port2]);
    } catch (_) { // service worker devenu inutilisable (remplacé, installation échouée)
      clearTimeout(timer);
      resolve(null);
    }
  });
}

/* ------------------------------------------------------------------- routage */

let cleanup = null;
let currentHash = '';
let depth = 0;
let replacing = false;
let isBackNavigation = false;
const scrollPositions = new Map();

function navigate(hash, replace = false) {
  if (location.hash === hash) return route();
  if (replace) {
    replacing = true;
    location.replace(hash);
  } else {
    location.hash = hash;
  }
}

function onHashChange() {
  const state = history.state;
  if (replacing) {
    replacing = false;
    isBackNavigation = false;
    history.replaceState({ depth }, '');
  } else if (state && typeof state.depth === 'number') {
    depth = state.depth; // retour/avance dans l'historique
    isBackNavigation = true;
  } else {
    depth += 1;
    isBackNavigation = false;
    history.replaceState({ depth }, '');
  }
  route();
}

/** Chemin issu de l'URL → forme canonique (au cas où le navigateur aurait décodé l'ancre). */
function canonicalRel(raw, isDir) {
  const segs = DAV.segments(raw).map(DAV.canonSegment);
  if (!segs.length) return '';
  return segs.join('/') + (isDir ? '/' : '');
}

function route() {
  if (currentHash) scrollPositions.set(currentHash, window.scrollY);
  if (cleanup) {
    try { cleanup(); } catch (err) { console.error(err); }
    cleanup = null;
  }
  const hash = location.hash || '#/';
  currentHash = hash;
  const path = hash.slice(1);
  updateTabs(path);
  if (!/^\/(play|offline)\//.test(path)) leaveCinema();
  let m;
  if (path === '/' || path === '') return navigate(currentSession() ? '#/browse/' : '#/login', true);
  if (path === '/login') return show(() => renderLogin(ctx));
  if (path === '/downloads' || path === '/downloads/') return show(() => renderDownloads(ctx, ''));
  if ((m = /^\/downloads\/(.*)$/.exec(path))) return show(() => renderDownloads(ctx, canonicalRel(m[1], true)));
  if (path === '/settings') return show(() => renderSettings(ctx));
  if ((m = /^\/offline\/([^/]+)/.exec(path))) return show(() => renderPlayer(ctx, { offlineId: DAV.safeDecode(m[1]) }));
  if ((m = /^\/play\/(.+)$/.exec(path))) {
    // Une vidéo téléchargée se lit sans connexion à kDrive.
    const rel = canonicalRel(m[1], false);
    const rec = ctx.dm.get(DAV.fileId(ctx.settings, rel));
    if (currentSession() || (rec && rec.status === 'done')) return show(() => renderPlayer(ctx, { rel }));
    return navigate('#/login', true);
  }
  if (!currentSession()) return navigate('#/login', true);
  if ((m = /^\/browse\/(.*)$/.exec(path))) return show(() => renderBrowse(ctx, canonicalRel(m[1], true)));
  return navigate('#/', true);
}

function show(render) {
  if (!isBackNavigation) window.scrollTo(0, 0);
  cleanup = render() || null;
}

function updateTabs(path) {
  const tab = path.startsWith('/downloads') ? 'downloads'
    : path.startsWith('/settings') || path.startsWith('/login') ? 'settings' : 'library';
  for (const a of document.querySelectorAll('.tab')) {
    const active = a.dataset.tab === tab;
    a.classList.toggle('active', active);
    if (active) a.setAttribute('aria-current', 'page'); else a.removeAttribute('aria-current');
  }
  // Écran de connexion sans connexion ni vidéo téléchargée : pas d'onglets.
  document.body.classList.toggle('no-tabs', !currentSession() && path.startsWith('/login') && !(ctx.dm && ctx.dm.list().length));
}

function updateBadge() {
  const badge = document.querySelector('.tab[data-tab="downloads"] .badge');
  if (!badge || !ctx.dm) return;
  const n = ctx.dm.activeCount();
  badge.textContent = n ? String(n) : '';
  badge.hidden = !n;
}

/* ----------------------------------------------------------- service worker */

const INSTALL_ERROR_KEY = 'sw-install-error'; // noté par le service worker (et par la vérification)
const UPDATE_TIMEOUT = 30000;
const UPDATE_TRIES = 3; // vérification réessayée après une erreur passagère (1,5 s puis 3 s)
const updateTimeout = () => (self.DAVIDEO_TEST && self.DAVIDEO_TEST.updateTimeout) || UPDATE_TIMEOUT;
const SILENT = 'le site de l’app ne répond pas';
let userAccepted = false;
let reloading = false;
let offered = null; // { worker, close } : message « Mettre à jour » affiché

const withTimeout = (promise, ms, message) => {
  let timer = 0;
  return Promise.race([promise, new Promise((_, reject) => { timer = setTimeout(() => reject(new Error(message)), ms); })])
    .finally(() => clearTimeout(timer));
};

/** Propose d'activer la version installée en attente ; un seul message, même redemandé. */
function offerUpdate(worker) {
  if (offered && offered.worker === worker && offered.close.el.isConnected && !offered.close.el.classList.contains('out')) return;
  const close = toast('Une nouvelle version de DAVidéo est disponible.', {
    key: 'update',
    action: 'Mettre à jour',
    duration: 0,
    onAction: () => {
      userAccepted = true;
      worker.postMessage({ type: 'skip-waiting' });
      // La nouvelle version ne prend la main qu'une fois terminées les requêtes de l'ancienne
      // (une vidéo regardée juste avant peut en laisser une en suspens). Recharger la page
      // attendrait aussi : on demande plutôt de fermer et rouvrir l'app, ce qui les interrompt.
      setTimeout(() => {
        if (!reloading) toast('Fermez puis rouvrez DAVidéo pour terminer la mise à jour' + howToQuit() + '.', { key: 'update', duration: 0 });
      }, 4000);
    },
  });
  offered = { worker, close };
}

/** Fermer complètement l'app : sur Mac, fermer la fenêtre ne quitte pas l'app du Dock. */
const howToQuit = () => (env.mac ? (env.standalone ? ' (⌘Q, puis rouvrez-la depuis le Dock)' : ' (fermez l’onglet, puis rouvrez la page)') : '');

/** Suit l'installation d'une nouvelle version : progression, puis proposition ou cause de l'échec. */
async function followInstall(worker, onStep, since, say) {
  const label = (r) => 'Nouvelle version' + (r && r.version ? ' ' + r.version : '') + ' trouvée : installation…'
    + (r && r.progress && r.progress.total ? ` ${r.progress.done}/${r.progress.total}` : '');
  const note = say(label(await askWorker({ type: 'version' }, 2000, worker)), { duration: 0 });
  onStep('Installation…');
  const poll = setInterval(() => askWorker({ type: 'version' }, 2000, worker).then((r) => {
    if (!r || worker.state !== 'installing') return;
    const msg = note.el.querySelector('.toast-msg');
    if (msg) msg.textContent = label(r);
    if (r.progress && r.progress.total) onStep(`Installation ${r.progress.done}/${r.progress.total}`);
  }).catch(() => {}), 700);
  const state = await new Promise((resolve) => {
    const check = () => {
      if (worker.state === 'installing') return;
      worker.removeEventListener('statechange', check);
      resolve(worker.state);
    };
    worker.addEventListener('statechange', check);
    check();
  }).finally(() => clearInterval(poll));
  if (state === 'redundant') {
    const e = await DAV.db.get('kv', INSTALL_ERROR_KEY).catch(() => null);
    const why = e && e.message && e.at >= since - 1000 ? e.message : 'installation interrompue. Réessayez.';
    say('Mise à jour impossible : ' + why, { duration: 15000 });
    return 'failed';
  }
  if (state === 'installed') offerUpdate(worker);
  else say('Nouvelle version installée : rechargez la page.', { duration: 8000 }); // déjà activée ailleurs
  return 'ready';
}

/*
 * Échecs de registration.update() : messages du navigateur, en anglais. Chromium donne le code HTTP
 * (« A bad HTTP response code (401) was received… ») ; Safari, pour une page d'erreur, se plaint du
 * type MIME (« MIME Type is not a JavaScript MIME type »), le plus souvent un refus d'accès.
 */
const httpCode = (raw) => (raw.match(/\b([45]\d\d)\b/) || [])[1] || '';
const authError = (raw) => /^40[13]$/.test(httpCode(raw)) || (!httpCode(raw) && /MIME|JavaScript/i.test(raw));
const NETWORK = /network|unknown error|load failed|connection|offline|internet|fetch/i;

function transientUpdateError(err) {
  const raw = String((err && err.message) || err || '');
  const code = httpCode(raw);
  return code ? code[0] === '5' : !authError(raw) && raw !== SILENT && NETWORK.test(raw);
}

/** Cause lisible d'un échec de vérification. */
function explainUpdateError(raw) {
  const code = httpCode(raw);
  if (authError(raw)) return code ? 'le site qui héberge l’app a refusé l’accès à ses fichiers (mot de passe demandé)' : 'le site de l’app n’a pas renvoyé le fichier attendu (accès refusé ?)';
  if (code[0] === '5') return `le site de l’app est momentanément indisponible (erreur ${code})`;
  if (code) return `le site de l’app a répondu par une erreur ${code}`;
  if (raw === SILENT) return SILENT;
  if (NETWORK.test(raw)) return 'le site de l’app est injoignable (réseau)';
  return raw;
}

/** Que faire, selon la cause (le mot de passe d'hébergement n'est proposé que s'il peut être en cause). */
function updateHint(authOk, raw) {
  const auth = authError(raw);
  const silent = raw === SILENT;
  const savePassword = ' Si le site de l’app demande un mot de passe, enregistrez-le dans Réglages › Hébergement de l’app, puis réessayez.';
  const reopen = ' Fermez puis rouvrez DAVidéo' + howToQuit() + ', puis réessayez.';
  if (!hasHostPassword()) return auth ? savePassword : silent ? reopen : ' Réessayez dans un moment.';
  if (auth && authOk === false) return ' Le site de l’app n’a pas accepté le mot de passe enregistré : retirez-le, saisissez-le à nouveau, puis réessayez.';
  if (auth || silent) return reopen;
  return ' Réessayez dans un moment.';
}

/** Échec de vérification, gardé pour Réglages › Diagnostic (la prochaine installation réussie l'efface). */
function noteUpdateError(message) {
  DAV.db.put('kv', { at: Date.now(), version: '', message }, INSTALL_ERROR_KEY).catch(() => {});
}

/** Enregistre le service worker ; renvoie une promesse de la registration (null en cas d'échec). */
function registerServiceWorker() {
  if (!env.serviceWorker) return Promise.resolve(null);
  const hadController = !!navigator.serviceWorker.controller;

  const registered = navigator.serviceWorker.register('sw.js', { updateViaCache: 'none' }).then((reg) => {
    ctx.swRegistration = reg;
    if (reg.waiting && hadController) offerUpdate(reg.waiting);
    reg.addEventListener('updatefound', () => {
      const worker = reg.installing;
      if (!worker) return;
      worker.addEventListener('statechange', () => {
        if (worker.state === 'installed' && navigator.serviceWorker.controller) offerUpdate(worker);
      });
    });
    // iOS garde les apps installées longtemps en mémoire : on vérifie les mises à jour au retour.
    let lastCheck = Date.now();
    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState === 'visible' && Date.now() - lastCheck > 3600e3) {
        lastCheck = Date.now();
        primeAuth().then(() => reg.update()).catch(() => {});
      }
    });
    return reg;
  }).catch((err) => {
    ctx.swFailed = true; // ex. fichier sw.js servi avec un mauvais type MIME
    ctx.swError = (err && err.message) || String(err);
    console.warn('Service worker non enregistré', err);
    return null;
  });

  navigator.serviceWorker.addEventListener('controllerchange', () => {
    if (hadController && userAccepted && !reloading) {
      reloading = true;
      location.reload();
    }
  });
  return registered;
}

/** Bouton « Recherche rapide » en haut de la barre latérale (écrans larges seulement, cf. CSS). */
function installPaletteButton(ctx) {
  const bar = document.querySelector('.tabbar');
  if (!bar || bar.querySelector('.palette-open')) return;
  const mac = /Mac/.test(navigator.platform || '') || ctx.env.mac;
  const btn = h('button', { class: 'palette-open', type: 'button', onclick: () => openPalette(ctx), 'aria-label': 'Recherche rapide' },
    h('span', { class: 'palette-open-label' }, 'Recherche rapide'),
    h('kbd', null, mac ? '⌘K' : 'Ctrl K'));
  bar.prepend(btn);
}

function fatal(err) {
  console.error(err);
  ctx.view.replaceChildren(h('section', { class: 'page' }, h('div', { class: 'section' }, banner('warn', 'alert', [
    h('strong', null, 'DAVidéo n’a pas pu démarrer. '),
    'Le stockage local (IndexedDB) est peut-être désactivé : quittez la navigation privée ou vérifiez les réglages de Safari. ',
    h('small', null, String((err && err.message) || err)),
  ]))));
}

/**
 * Mac (tout écran hors iPhone et iPad) : une vidéo ouverte d'un clic démarre en plein écran
 * (Réglages › Lecture › « Lecture en plein écran », activé par défaut). Safari n'accepte le plein
 * écran que pendant le geste, alors que le lecteur s'affiche un instant après : on le demande donc
 * au clic, pour toute la page, et la vidéo occupe alors tout l'écran (classe « cinema »). Échap en
 * sort et laisse la page du lecteur ; quitter le lecteur en sort aussi.
 */
function installCinema() {
  const root = document.documentElement;
  const fullscreenElement = () => document.fullscreenElement || document.webkitFullscreenElement || null;
  const onChange = () => { if (!fullscreenElement()) root.classList.remove('cinema'); };
  const onError = () => root.classList.remove('cinema');
  document.addEventListener('fullscreenchange', onChange);
  document.addEventListener('webkitfullscreenchange', onChange);
  document.addEventListener('fullscreenerror', onError);
  document.addEventListener('webkitfullscreenerror', onError);
  // Phase de bouillonnement : un clic déjà traité (sélection multiple, menu…) est ignoré.
  document.addEventListener('click', (e) => {
    if (env.ios || ctx.prefs.desktopFullscreen === false) return;
    if (e.defaultPrevented || e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
    const link = e.target.closest && e.target.closest('a[href^="#/play/"], a[href^="#/offline/"]');
    if (!link || fullscreenElement()) return;
    const request = root.requestFullscreen || root.webkitRequestFullscreen;
    if (!request) return;
    root.classList.add('cinema');
    try {
      const result = request.call(root);
      if (result && typeof result.catch === 'function') result.catch(onError);
    } catch (_) { onError(); }
  });
}

/** Sortie du mode cinéma (changement d'écran) : plus de plein écran de page hors du lecteur. */
function leaveCinema() {
  const root = document.documentElement;
  if (!root.classList.contains('cinema')) return;
  root.classList.remove('cinema');
  if (!(document.fullscreenElement || document.webkitFullscreenElement)) return;
  try {
    const result = (document.exitFullscreen || document.webkitExitFullscreen).call(document);
    if (result && typeof result.catch === 'function') result.catch(() => {});
  } catch (_) { /* déjà sorti */ }
}

async function main() {
  ctx.applyVideoPrefs();
  unlockVideoOnFirstGesture(ctx.video);
  // Hors ligne : classe sur <html>, qui grise les actions demandant kDrive (data-online-only, app.css).
  const syncOnline = () => document.documentElement.classList.toggle('offline', navigator.onLine === false);
  addEventListener('online', syncOnline);
  addEventListener('offline', syncOnline);
  syncOnline();
  installCinema();
  // Un fichier lâché hors d'un dossier (lecteur, réglages…) ne doit pas remplacer l'app par ce
  // fichier : seuls les dossiers de la bibliothèque acceptent un dépôt (envoi vers kDrive).
  for (const type of ['dragover', 'drop']) {
    window.addEventListener(type, (e) => {
      if (e.dataTransfer && Array.from(e.dataTransfer.types || []).includes('Files')) e.preventDefault();
    });
  }
  if (!history.state || typeof history.state.depth !== 'number') history.replaceState({ depth: 0 }, '');
  depth = history.state.depth;

  // Avant le premier affichage, uniquement des données locales : l'app s'ouvre tout de suite,
  // même sans réseau ou avec un réseau qui ne répond pas (Wi-Fi de train ou d'hôtel…).
  const [saved] = await Promise.all([DAV.getSettings(), loadSession(), loadHostAuth()]);
  ctx.settings = saved && saved.mode === 'kdrive' && saved.url ? saved : null; // null : jamais connecté
  onSession((s) => { // connexion, reconnexion, autre kDrive
    if (!s) return;
    const { invalid: _invalid, ...clean } = s;
    if (!ctx.settings || JSON.stringify(ctx.settings) !== JSON.stringify(clean)) ctx.settings = clean;
  });
  const registered = registerServiceWorker();
  // Stockage persistant : exclut les données de l'effacement automatique (Safari l'accorde
  // surtout à l'app ouverte depuis l'écran d'accueil). Aucune fenêtre n'est affichée.
  if (currentSession()) ctx.requestPersistence();

  ctx.dm = new DownloadManager(() => ctx.settings);
  ctx.dm.addEventListener('change', (e) => { refreshDownloadButtons(ctx, e.detail.id); refreshFolderChrome(ctx); updateBadge(); });
  ctx.dm.addEventListener('progress', (e) => refreshDownloadButtons(ctx, e.detail.id));
  await ctx.dm.init();

  if ('scrollRestoration' in history) history.scrollRestoration = 'manual';
  window.addEventListener('hashchange', onHashChange);
  onSession(() => updateTabs((location.hash || '#/').slice(1)));
  route();
  updateBadge();
  window.__davideo = ctx; // accès de diagnostic depuis la console
  installPalette(ctx);
  installPaletteButton(ctx);
  loadMetadata().catch(() => {});
  loadProgress(ctx.settings, null).catch(() => {});
  // Durée apprise en faisant une vignette : affichée sur la vignette sans attendre la lecture.
  onThumbDuration((item, seconds) => { if (ctx.settings) rememberDuration(ctx.settings, item, seconds); });

  // Après l'affichage : identifiants d'hébergement transmis à Safari (seulement si l'app est sur un
  // site protégé), puis recherche de mise à jour, que la vérification automatique du navigateur rate.
  Promise.all([primeAuth(), registered]).then(([ok, reg]) => {
    if (ok && reg) reg.update().catch(() => {});
  });
}

main().catch(fatal);
