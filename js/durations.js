/*
 * DAVidéo — durées des vidéos, affichées sur les vignettes de la grille.
 * kDrive (WebDAV) ne donne pas la durée dans la liste d'un dossier : DAVidéo retient celle de chaque
 * vidéo lue, ou dont la vignette a été faite, sur cet appareil (gardée dans localStorage).
 * Clé : chemin du fichier sur le serveur, segments encodés comme encodeURIComponent.
 */
const { rootUrl, canonSegment } = self.DAV;

const LOCAL_KEY = 'davideo3.durations';
const MAX_LOCAL = 3000;
let local = null;
let saveTimer = 0;
const listeners = new Set();

function loadLocal() {
  if (local) return local;
  try { local = new Map(Object.entries(JSON.parse(localStorage.getItem(LOCAL_KEY) || '{}'))); } catch (_) { local = new Map(); }
  return local;
}

/** Chemin canonique du fichier (« /Films/Mon%20film.mp4 »), ou null. */
export function durationKey(settings, item) {
  try {
    const target = new URL(rootUrl(settings, document.baseURI) + item.rel);
    return '/' + target.pathname.split('/').filter(Boolean).map(canonSegment).join('/');
  } catch (_) {
    return null;
  }
}

/** Durée connue en secondes, ou null. */
export function durationFor(settings, item) {
  const key = durationKey(settings, item);
  const d = key ? loadLocal().get(key) : 0;
  return d > 0 ? d : null;
}

/** Retient une durée apprise pendant la lecture. */
export function rememberDuration(settings, item, seconds) {
  if (!(seconds > 0) || !Number.isFinite(seconds) || !item) return;
  const key = durationKey(settings, item);
  if (!key) return;
  const map = loadLocal();
  if (Math.abs((map.get(key) || 0) - seconds) < 0.5) return;
  map.delete(key);
  map.set(key, Math.round(seconds * 10) / 10);
  while (map.size > MAX_LOCAL) map.delete(map.keys().next().value);
  clearTimeout(saveTimer);
  saveTimer = setTimeout(() => {
    try { localStorage.setItem(LOCAL_KEY, JSON.stringify(Object.fromEntries(map))); } catch (_) { /* stockage plein */ }
  }, 400);
  listeners.forEach((fn) => { try { fn(key); } catch (_) { /* vue fermée */ } });
}

/** Renommage : la durée apprise suit le fichier (l'ancienne clé est oubliée). */
export function moveDuration(settings, fromItem, toItem) {
  const from = durationKey(settings, fromItem);
  const to = durationKey(settings, toItem);
  const map = loadLocal();
  if (!from || !to || from === to || !map.has(from)) return;
  map.set(to, map.get(from));
  map.delete(from);
  try { localStorage.setItem(LOCAL_KEY, JSON.stringify(Object.fromEntries(map))); } catch (_) { /* stockage plein */ }
}

/** Prévient quand une durée est apprise ; renvoie la fonction de désabonnement. */
export function onDuration(fn) {
  listeners.add(fn);
  return () => listeners.delete(fn);
}
