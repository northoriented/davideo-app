/*
 * DAVidéo 3 — service worker.
 *
 *  1. Met l'application en cache pour qu'elle s'ouvre sans réseau.
 *  2. Sert les URL virtuelles « __dav__/… » utilisées par <video> et <img>, qui ne peuvent
 *     pas envoyer d'en-tête Authorization eux-mêmes :
 *       __dav__/f/<rel>?s=<taille>  fichier : copie locale si téléchargé, sinon relais vers le
 *                              WebDAV du kDrive (identifiants enregistrés) avec requêtes Range (206).
 *       __dav__/img/<rel>      image du kDrive (affiche), gardée en cache.
 *       __dav__/o/<id>/<nom>   fichier téléchargé.
 * Les identifiants du kDrive ne partent que vers le kDrive ; ceux du site qui héberge l'app
 * (« host-auth », facultatifs) ne servent qu'à lire les fichiers de l'app.
 */
'use strict';

importScripts('js/shared.js');

const VERSION = '3.0.2';
const SHELL_PREFIX = 'davideo3-shell-'; // noms distincts de ceux de DAVidéo 2 (même site possible)
const SHELL_CACHE = SHELL_PREFIX + VERSION;
const ART_CACHE = 'davideo3-art';
const ART_MAX_ENTRIES = 1500;
const ART_MAX_BYTES = 8 * 1024 * 1024;

const SHELL_FILES = [
  'index.html',
  'manifest.webmanifest',
  'css/app.css',
  'js/shared.js',
  'js/theme.js',
  'js/app.js',
  'js/ui.js',
  'js/drive.js',
  'js/host-access.js',
  'js/library.js',
  'js/subtitles.js',
  'js/download-manager.js',
  'js/components.js',
  'js/thumbnails.js',
  'js/durations.js',
  'js/player-controls.js',
  'js/positions.js',
  'js/metadata.js',
  'js/sheets.js',
  'js/command-palette.js',
  'js/file-ops.js',
  'js/upload.js',
  'js/new-folder.js',
  'js/rename.js',
  'js/views/browse.js',
  'js/views/player.js',
  'js/views/downloads.js',
  'js/views/settings.js',
  'js/views/login.js',
  'icons/app-1.4.6.svg',
  'icons/app-1.4.6-192.png',
  'icons/app-1.4.6-512.png',
  'icons/app-1.4.6-180.png',
  'icons/app-1.4.6-maskable-512.png',
];
const SHELL_SET = new Set(SHELL_FILES);

/* --------------------------------------------------------------- cycle de vie */

/*
 * Installation (1.4.23) : une seule erreur faisait échouer toute la mise à jour, sans message.
 * Désormais : 4 fichiers à la fois, chacun réessayé (erreur réseau, délai, erreur 5xx du WebDAV),
 * le cache des images vidé s'il manque de place, et la cause d'un échec gardée pour le diagnostic.
 */
const INSTALL_PARALLEL = 4;
const INSTALL_TRIES = 5; // erreurs passagères de l'hébergement parfois en salves de plusieurs secondes
const INSTALL_TIMEOUT = 20000;
const INSTALL_ERROR_KEY = 'sw-install-error';
const pause = (ms) => new Promise((r) => setTimeout(r, ms));
const installProgress = { done: 0, total: SHELL_FILES.length }; // affiché par Réglages pendant l'installation

self.addEventListener('install', (event) => {
  event.waitUntil(installShell().catch(async (err) => {
    const message = (err && err.message) || String(err);
    await DAV.db.put('kv', { at: Date.now(), version: VERSION, message }, INSTALL_ERROR_KEY).catch(() => {});
    throw err; // l'ancienne version reste en place
  }));
  // Pas de skipWaiting() automatique : la page propose la mise à jour à l'utilisateur.
});

async function installShell() {
  const cache = await caches.open(SHELL_CACHE);
  // Hébergement protégé par mot de passe (ex. dossier pCloud) : les fichiers exigent une
  // authentification que le navigateur n'a pas toujours en mémoire (app ouverte depuis l'écran
  // d'accueil). On réessaie alors avec les identifiants de l'hébergement (jamais ceux du kDrive).
  let auth = null;
  const get = async (url) => {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), INSTALL_TIMEOUT);
    try {
      let res = await fetch(new Request(url, { cache: 'reload', signal: ctrl.signal }));
      if (res.status === 401) {
        if (auth === null) auth = DAV.basicAuth(await DAV.getHostAuth().catch(() => null)) || '';
        if (auth) res = await fetch(new Request(url, { cache: 'reload', credentials: 'omit', headers: { Authorization: auth }, signal: ctrl.signal }));
      }
      return res;
    } finally {
      clearTimeout(timer);
    }
  };
  const one = async (url) => {
    for (let attempt = 1; ; attempt += 1) {
      let res = null;
      let problem = '';
      try {
        res = await get(url);
        if (res.ok) {
          await putWithRoom(cache, url, res);
          installProgress.done += 1;
          return;
        }
        problem = 'HTTP ' + res.status;
        if (res.status === 401) {
          throw new Error('L’hébergement de l’app demande un mot de passe pour lire ses fichiers (' + url + ') : enregistrez-le dans Réglages › Hébergement de l’app.');
        }
      } catch (err) {
        if (err && /^L’hébergement de l’app demande/.test(err.message)) throw err;
        if (err && err.name === 'QuotaExceededError') throw new Error('Plus de place sur l’appareil pour la mise à jour (' + url + ')');
        problem = (err && err.name === 'AbortError') ? 'délai dépassé' : 'réseau';
      }
      const retry = !res || res.status >= 500 || res.status === 408 || res.status === 429;
      if (!retry || attempt >= INSTALL_TRIES) throw new Error('Mise en cache impossible : ' + url + ' (' + problem + ')');
      await pause(Math.min(12000, 1500 * 2 ** (attempt - 1))); // 1,5 s, 3 s, 6 s, 12 s
    }
  };
  const queue = SHELL_FILES.slice();
  const worker = async () => { while (queue.length) await one(queue.shift()); };
  await Promise.all(Array.from({ length: INSTALL_PARALLEL }, worker));
  await DAV.db.del('kv', INSTALL_ERROR_KEY).catch(() => {});
}

/** Met en cache ; s'il manque de place, vide le cache des images (refait au besoin) et réessaie. */
async function putWithRoom(cache, url, res) {
  const copy = res.clone();
  try {
    await cache.put(url, res);
  } catch (err) {
    if (!err || err.name !== 'QuotaExceededError') throw err;
    await caches.delete(ART_CACHE);
    await cache.put(url, copy);
  }
}

self.addEventListener('activate', (event) => {
  event.waitUntil((async () => {
    const keys = await caches.keys();
    await Promise.all(keys
      .filter((k) => k.startsWith(SHELL_PREFIX) && k !== SHELL_CACHE)
      .map((k) => caches.delete(k)));
    await self.clients.claim();
  })());
});

self.addEventListener('message', (event) => {
  const msg = event.data || {};
  if (msg.type === 'skip-waiting') {
    self.skipWaiting();
  } else if (msg.type === 'version' && event.ports[0]) {
    event.ports[0].postMessage({ version: VERSION, progress: installProgress });
  } else if (msg.type === 'clear-art') {
    event.waitUntil(caches.delete(ART_CACHE).then(() => event.ports[0] && event.ports[0].postMessage({ ok: true })));
  }
});

/* ------------------------------------------------------------------- routage */

self.addEventListener('fetch', (event) => {
  const req = event.request;
  const url = new URL(req.url);
  if (url.origin !== self.location.origin) return; // WebDAV distant (CORS) : réseau
  const scopePath = new URL(self.registration.scope).pathname;
  if (!url.pathname.startsWith(scopePath)) return;
  const path = url.pathname.slice(scopePath.length);

  if (path.startsWith(DAV.ROUTE)) {
    event.respondWith(virtualFile(req, url, path.slice(DAV.ROUTE.length)));
    return;
  }
  if (req.method !== 'GET') return;
  if (req.mode === 'navigate' && (path === '' || path === 'index.html')) {
    event.respondWith(appShell(req));
    return;
  }
  // Uniquement les fichiers de l'application : si DAVidéo est hébergée sur un serveur de fichiers
  // (ex. dans pCloud), les autres fichiers du même site ne doivent pas passer par ici.
  if (SHELL_SET.has(path)) event.respondWith(fromShell(req));
});

const appShell = (req) => shellPage('index.html', req);

/** Page de l'app : copie en cache, sinon le réseau. */
async function shellPage(name, req) {
  const cache = await caches.open(SHELL_CACHE);
  const hit = await cache.match(name);
  if (hit) return hit.redirected ? cleanCopy(hit) : hit;
  return fetch(req);
}

async function fromShell(req) {
  const cache = await caches.open(SHELL_CACHE);
  return (await cache.match(req, { ignoreSearch: true })) || fetch(req);
}

/** Une réponse issue d'une redirection ne peut pas servir une navigation : on la recopie. */
function cleanCopy(res) {
  return new Response(res.body, { status: res.status, statusText: res.statusText, headers: res.headers });
}

function text(status, message) {
  return new Response(message, { status, headers: { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store' } });
}

async function virtualFile(req, url, sub) {
  try {
    const slash = sub.indexOf('/');
    const kind = slash < 0 ? sub : sub.slice(0, slash);
    const rest = slash < 0 ? '' : sub.slice(slash + 1);
    if (kind === 'f') return await fileResponse(req, url, rest);
    if (kind === 'img') return await imageResponse(req, rest);
    if (kind === 'o') return await offlineById(req, rest);
    return text(404, 'Route inconnue');
  } catch (err) {
    return text(502, 'DAVidéo : ' + ((err && err.message) || err));
  }
}

/* ------------------------------------------------------------------ fichiers */

async function fileResponse(req, url, rel) {
  const settings = await DAV.getSettings();
  if (!settings) return text(401, 'Aucun kDrive configuré');
  const rec = await DAV.db.get('downloads', DAV.fileId(settings, rel));
  if (rec && rec.status === 'done') return DAV.offlineResponse(rec, req.headers.get('Range'), req.method);
  const target = DAV.rootUrl(settings, self.registration.scope) + rel;
  return relay(req, settings, target, DAV.nameOf(rel), Number(url.searchParams.get('s')) || 0);
}

async function offlineById(req, rest) {
  const id = DAV.safeDecode(rest.split('/')[0]);
  const rec = await DAV.db.get('downloads', id);
  if (!rec || rec.status !== 'done') return text(404, 'Vidéo non disponible hors ligne');
  return DAV.offlineResponse(rec, req.headers.get('Range'), req.method);
}

/** Relaie une requête de lecture vers le WebDAV du kDrive, en ajoutant l'authentification. */
async function relay(req, settings, target, name, sizeHint) {
  const headers = new Headers();
  const auth = DAV.basicAuth(settings);
  if (auth) headers.set('Authorization', auth);
  const range = req.headers.get('Range');
  if (range) headers.set('Range', range);
  const method = req.method === 'HEAD' ? 'HEAD' : 'GET';

  const res = await fetch(target, { method, headers, credentials: 'omit', cache: 'no-store', redirect: 'follow' });

  const out = new Headers({
    'Content-Type': DAV.pickType(res.headers.get('Content-Type'), name),
    'Accept-Ranges': 'bytes',
    'Cache-Control': 'no-store',
    'X-DAVideo-Source': 'network',
  });
  for (const key of ['Content-Length', 'Content-Range', 'Last-Modified', 'ETag']) {
    const value = res.headers.get(key);
    if (value) out.set(key, value);
  }
  const encoded = (res.headers.get('Content-Encoding') || 'identity') !== 'identity';
  if (encoded) out.delete('Content-Length'); // le corps reçu est déjà décompressé
  const noBody = method === 'HEAD' || [204, 205, 304].includes(res.status);

  // Serveur qui ignore Range : on découpe nous-mêmes, Safari exige une réponse 206.
  if (range && res.status === 200 && !noBody && !encoded) {
    const total = Number(res.headers.get('Content-Length')) || sizeHint;
    const r = total ? DAV.parseRange(range, total) : null;
    if (r === 'unsatisfiable') {
      res.body && res.body.cancel().catch(() => {});
      return new Response(null, { status: 416, headers: { 'Content-Range': 'bytes */' + total } });
    }
    if (r) {
      out.set('Content-Range', 'bytes ' + r.start + '-' + r.end + '/' + total);
      out.set('Content-Length', String(r.end - r.start + 1));
      return new Response(DAV.sliceStream(res.body, r.start, r.end - r.start + 1), { status: 206, headers: out });
    }
  }

  // Connexion directe dont le CORS n'expose pas Content-Range : on le reconstitue.
  if (res.status === 206 && !out.has('Content-Range') && sizeHint) {
    const r = DAV.parseRange(range, sizeHint);
    if (r && r !== 'unsatisfiable') {
      const length = Number(res.headers.get('Content-Length')) || r.end - r.start + 1;
      out.set('Content-Range', 'bytes ' + r.start + '-' + (r.start + length - 1) + '/' + sizeHint);
      out.set('Content-Length', String(length));
    }
  }

  return new Response(noBody ? null : res.body, { status: res.status, statusText: res.statusText, headers: out });
}

/* -------------------------------------------------------------------- images */

async function imageResponse(req, rel) {
  const cache = await caches.open(ART_CACHE);
  const key = new Request(req.url);
  const hit = await cache.match(key);
  if (hit) return hit;

  const settings = await DAV.getSettings();
  if (!settings) return text(401, 'Aucun kDrive configuré');
  const headers = new Headers();
  const auth = DAV.basicAuth(settings);
  if (auth) headers.set('Authorization', auth);
  const res = await fetch(DAV.rootUrl(settings, self.registration.scope) + rel, { headers, credentials: 'omit', cache: 'no-store' });
  if (!res.ok) return new Response(null, { status: res.status });

  const blob = await res.blob();
  const response = new Response(blob, {
    headers: { 'Content-Type': DAV.pickType(res.headers.get('Content-Type'), DAV.nameOf(rel)), 'Cache-Control': 'no-store' },
  });
  if (blob.size <= ART_MAX_BYTES) {
    cache.put(key, response.clone()).then(() => trim(cache)).catch(() => {});
  }
  return response;
}

let trimCounter = 0;
async function trim(cache) {
  if (++trimCounter % 50 !== 0) return;
  const keys = await cache.keys();
  const excess = keys.length - ART_MAX_ENTRIES;
  for (let i = 0; i < excess; i++) await cache.delete(keys[i]); // les plus anciennes d'abord
}
