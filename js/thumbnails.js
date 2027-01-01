/*
 * DAVidéo 3 — vignettes fabriquées sur l'appareil.
 *
 * kDrive ne donne pas de vignettes aux autres sites (son API est réservée à kdrive.infomaniak.com).
 * Pour chaque vidéo affichée : son affiche si elle en a une (« Film.jpg » à côté de « Film.mp4 »),
 * réduite ; sinon une image extraite de la vidéo elle-même, par un lecteur caché (muet), à environ
 * 10 % de sa durée. Une vidéo à la fois : seuls l'index du fichier et quelques Mo autour de
 * l'image sont lus. L'image est gardée dans IndexedDB : affichage immédiat la fois suivante, et
 * hors ligne pour les vidéos téléchargées. La durée apprise au passage s'affiche sur la vignette.
 */

import { connected, relayUrl } from './drive.js';

const { db } = self.DAV;

const PREFIX = 'thumb3|';
const VIDEO_PARALLEL = 1; // un seul lecteur caché à la fois (décodeurs limités sur iPhone)
const IMAGE_PARALLEL = 3;
const VIDEO_TIMEOUT = 25000;
const MAX_WIDTH = 480; // largeur des vignettes enregistrées (affichées en 2× dans la grille)
const keyRange = () => IDBKeyRange.bound(PREFIX, PREFIX + '\uffff');

const URL_CACHE_MAX = 200; // URL objet gardées en mémoire (LRU) : les plus anciennes sont libérées
const urls = new Map(); // clé → URL objet, de la moins à la plus récemment utilisée
const reads = new Map(); // clé → lecture IndexedDB en cours (évite les lectures en double)

/** URL objet déjà créée pour cette clé, marquée comme récemment utilisée, ou null. */
function cachedUrl(key) {
  const url = urls.get(key);
  if (url === undefined) return null;
  urls.delete(key);
  urls.set(key, url);
  return url;
}

/** Garde une URL objet ; au-delà de URL_CACHE_MAX, libère les plus anciennes encore affichées nulle part. */
function rememberUrl(key, url) {
  urls.delete(key);
  urls.set(key, url);
  if (urls.size <= URL_CACHE_MAX) return;
  const shown = new Set(Array.from(document.images, (img) => img.getAttribute('src')));
  for (const v of document.querySelectorAll('video[poster]')) shown.add(v.getAttribute('poster'));
  for (const [k, u] of urls) {
    if (urls.size <= URL_CACHE_MAX) break;
    if (k === key || shown.has(u)) continue; // encore affichée : libérée lors d'un prochain passage
    urls.delete(k);
    URL.revokeObjectURL(u);
  }
}
const missing = new Set(); // clés sans vignette possible (session en cours) : pas de nouvel essai
const queues = { video: [], image: [] };
const active = { video: 0, image: 0 };
let durationSink = null;

/** Reçoit les durées apprises en fabriquant les vignettes : fn(item, secondes). */
export function onThumbDuration(fn) { durationSink = fn; }

export const thumbKey = (id, item) => `${PREFIX}${id}|${item.size || 0}|${item.mtime || 0}`;

/** Vignette enregistrée : Blob, ou { jpg: ArrayBuffer } quand IndexedDB refuse les Blob. */
function asBlob(value) {
  if (value instanceof Blob) return value;
  if (value && value.jpg instanceof ArrayBuffer) return new Blob([value.jpg], { type: value.type || 'image/jpeg' });
  return null;
}

async function saveThumb(key, blob) {
  try {
    await db.put('kv', blob, key);
  } catch (_) {
    try { await db.put('kv', { jpg: await blob.arrayBuffer(), type: blob.type || 'image/jpeg' }, key); } catch (__) { /* stockage plein */ }
  }
}

/** URL de la vignette déjà enregistrée sur l'appareil, sinon null. */
export function storedThumb(key) {
  const known = cachedUrl(key);
  if (known) return Promise.resolve(known);
  if (reads.has(key)) return reads.get(key);
  const reading = readStored(key).finally(() => reads.delete(key));
  reads.set(key, reading);
  return reading;
}

async function readStored(key) {
  let value = null;
  try { value = await db.get('kv', key); } catch (_) { return null; }
  const again = cachedUrl(key); // créée entre-temps par une autre demande
  if (again) return again;
  const image = asBlob(value);
  if (!image) return null;
  const url = URL.createObjectURL(image);
  rememberUrl(key, url);
  return url;
}

/**
 * Vignette d'une vidéo : enregistrée, sinon fabriquée. Résout avec son URL, ou null.
 * job : { key, item (la vidéo), source (son affiche, sinon la vidéo elle-même) }.
 */
export async function requestThumb({ key, item, source, el }, opts = {}) {
  // skipStored : l'appelant vient de lire la vignette enregistrée (storedThumb) sans la trouver.
  const known = opts.skipStored ? cachedUrl(key) : await storedThumb(key);
  if (known || missing.has(key) || !connected() || navigator.onLine === false) return known;
  const src = source || item;
  const kind = src.kind === 'image' ? 'image' : 'video';
  return new Promise((resolve) => {
    // els : lignes qui attendent la vignette (null : un appelant sans ligne, elle est toujours voulue).
    const pending = queues[kind].find((j) => j.key === key);
    if (pending) {
      pending.resolvers.push(resolve);
      if (!el) pending.els = null;
      else if (pending.els) pending.els.push(el);
    } else queues[kind].push({ key, item, source: src, els: el ? [el] : null, resolvers: [resolve] });
    pump(kind);
  });
}

// Défilement en cours : pas de nouvelle vignette (lecture d'un morceau de vidéo, image décodée puis
// encodée en JPEG sur l'appareil), pour que le défilement reste fluide. La file reprend dès que la
// page ne bouge plus depuis SCROLL_IDLE ms ; une vignette déjà commencée se termine.
const SCROLL_IDLE = 300;
let lastScroll = -Infinity;
let resumeTimer = 0;
if (typeof addEventListener === 'function') {
  addEventListener('scroll', () => { lastScroll = performance.now(); }, { passive: true, capture: true });
}

function pump(kind) {
  const quiet = performance.now() - lastScroll;
  if (quiet < SCROLL_IDLE) {
    if (!resumeTimer) {
      resumeTimer = setTimeout(() => { resumeTimer = 0; pump('video'); pump('image'); }, SCROLL_IDLE - quiet + 20);
    }
    return;
  }
  const limit = kind === 'image' ? IMAGE_PARALLEL : VIDEO_PARALLEL;
  while (active[kind] < limit && queues[kind].length) {
    const job = takeNext(queues[kind]);
    if (!job) break;
    active[kind] += 1;
    makeThumb(job, kind).catch(() => null).then((url) => {
      active[kind] -= 1;
      job.resolvers.forEach((r) => r(url));
      pump(kind);
    });
  }
}

// Une ligne à l'écran passe d'abord (els : les lignes qui attendent, si l'appelant les donne) : après
// un long défilement, la file contient aussi les lignes dépassées, faites ensuite dans l'ordre.
// Les demandes dont toutes les lignes ont quitté la page (dossier quitté, liste redessinée après un
// renommage…) sont abandonnées : inutile de charger un morceau de vidéo pour une ligne disparue, ou
// de demander un fichier qui a changé de nom.
function takeNext(queue) {
  for (let i = queue.length - 1; i >= 0; i--) {
    const job = queue[i];
    if (job.els && !job.els.some((el) => el.isConnected)) {
      queue.splice(i, 1);
      job.resolvers.forEach((r) => r(null));
    }
  }
  if (!queue.length) return null;
  const i = queue.findIndex((job) => job.els && job.els.some(onScreen));
  return queue.splice(i < 0 ? 0 : i, 1)[0];
}

function onScreen(el) {
  if (!el.isConnected) return false;
  const r = el.getBoundingClientRect();
  return r.bottom > 0 && r.top < innerHeight && r.right > 0 && r.left < innerWidth;
}

async function makeThumb(job, kind) {
  let blob = null;
  try {
    if (kind === 'image') {
      blob = await imageThumb(relayUrl(job.source));
    } else {
      const grabbed = await grabFrame(relayUrl(job.source));
      blob = grabbed.blob;
      if (grabbed.duration > 0 && durationSink) {
        try { durationSink(job.item, grabbed.duration); } catch (_) { /* rien */ }
      }
    }
  } catch (_) {
    blob = null;
  }
  if (!blob) {
    if (connected() && navigator.onLine !== false) missing.add(job.key);
    return null;
  }
  await saveThumb(job.key, blob);
  const known = cachedUrl(job.key);
  if (known) return known;
  const url = URL.createObjectURL(blob);
  rememberUrl(job.key, url);
  return url;
}

/* ------------------------------------------------------------ fabrication */

/** Image réduite à MAX_WIDTH (JPEG), ou l'image telle quelle si la réduction échoue. */
async function imageThumb(src) {
  const res = await fetch(src, { cache: 'no-store' });
  if (!res.ok) throw new Error('HTTP ' + res.status);
  const blob = await res.blob();
  if (blob.size < 100) throw new Error('image vide');
  try {
    const bitmap = await createImageBitmap(blob);
    const scale = Math.min(1, MAX_WIDTH / bitmap.width);
    if (scale >= 1 && blob.size < 200e3) { bitmap.close && bitmap.close(); return blob; }
    const canvas = document.createElement('canvas');
    canvas.width = Math.max(1, Math.round(bitmap.width * scale));
    canvas.height = Math.max(1, Math.round(bitmap.height * scale));
    canvas.getContext('2d').drawImage(bitmap, 0, 0, canvas.width, canvas.height);
    bitmap.close && bitmap.close();
    return (await toJpeg(canvas)) || blob;
  } catch (_) {
    return blob;
  }
}

const toJpeg = (canvas) => new Promise((resolve) => {
  try { canvas.toBlob((b) => resolve(b && b.size > 100 ? b : null), 'image/jpeg', 0.75); } catch (_) { resolve(null); }
});

const wait = (ms) => new Promise((r) => setTimeout(r, ms));

/** Une image vient-elle d'être présentée ? (requestVideoFrameCallback si disponible, sinon un court délai.) */
function frameShown(video, ms = 1500) {
  if (typeof video.requestVideoFrameCallback !== 'function') return wait(250);
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, ms);
    video.requestVideoFrameCallback(() => { clearTimeout(timer); resolve(); });
  });
}

/** Dessine l'image courante ; null si elle est vide (noire ou transparente : pas encore décodée). */
async function draw(video) {
  const w = video.videoWidth;
  const h = video.videoHeight;
  if (!w || !h) return null;
  const scale = Math.min(1, MAX_WIDTH / w);
  const canvas = document.createElement('canvas');
  canvas.width = Math.max(1, Math.round(w * scale));
  canvas.height = Math.max(1, Math.round(h * scale));
  const c = canvas.getContext('2d', { willReadFrequently: true });
  c.drawImage(video, 0, 0, canvas.width, canvas.height);
  if (blank(c, canvas.width, canvas.height)) return null;
  return toJpeg(canvas);
}

/** Image uniforme (noire, transparente) : rien n'a encore été décodé, ou plan vide. */
function blank(c, w, h) {
  try {
    const step = Math.max(1, Math.floor(Math.min(w, h) / 12));
    const data = c.getImageData(0, 0, w, h).data;
    let min = 255;
    let max = 0;
    for (let y = 0; y < h; y += step) {
      for (let x = 0; x < w; x += step) {
        const i = (y * w + x) * 4;
        const v = data[i + 3] === 0 ? 0 : (data[i] + data[i + 1] + data[i + 2]) / 3;
        if (v < min) min = v;
        if (v > max) max = v;
      }
    }
    return max - min < 6 && max < 24;
  } catch (_) {
    return false; // lecture des pixels refusée : on garde l'image
  }
}

/**
 * Image extraite d'une vidéo (relais du service worker) : { blob, duration }.
 * Lecteur caché et muet ; position ≈ 10 % de la durée (entre 5 s et 5 min). Si l'image est vide
 * (iOS ne décode pas toujours une vidéo en pause), une courte lecture muette, puis nouvel essai
 * un peu plus loin.
 */
function grabFrame(src) {
  return new Promise((resolve, reject) => {
    const video = document.createElement('video');
    video.muted = true;
    video.defaultMuted = true;
    video.playsInline = true;
    video.setAttribute('muted', '');
    video.setAttribute('playsinline', '');
    video.setAttribute('webkit-playsinline', '');
    video.preload = 'auto';
    video.setAttribute('aria-hidden', 'true');
    video.style.cssText = 'position:fixed;left:-9999px;top:0;width:160px;height:90px;opacity:0;pointer-events:none';
    let settled = false;
    const finish = (err, value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try { video.pause(); } catch (_) { /* rien */ }
      video.removeAttribute('src');
      try { video.load(); } catch (_) { /* rien */ }
      video.remove();
      if (err) reject(err); else resolve(value);
    };
    const timer = setTimeout(() => finish(new Error('délai dépassé')), VIDEO_TIMEOUT);
    const seekTo = (t) => new Promise((ok) => {
      video.addEventListener('seeked', ok, { once: true });
      try { video.currentTime = t; } catch (_) { ok(); }
    });
    video.addEventListener('error', () => finish(new Error('vidéo illisible')), { once: true });
    video.addEventListener('loadedmetadata', async () => {
      try {
        const d = Number.isFinite(video.duration) && video.duration > 0 ? video.duration : 0;
        const t = d ? Math.min(Math.max(d * 0.1, Math.min(5, d / 2)), 300, Math.max(0, d - 1)) : 1;
        await seekTo(t);
        await frameShown(video);
        let blob = await draw(video);
        if (!blob && !settled) {
          // iOS : image pas encore décodée, ou plan noir. Courte lecture muette, puis un peu plus loin.
          await video.play().catch(() => {});
          await frameShown(video);
          video.pause();
          blob = await draw(video);
          if (!blob && d > 30 && !settled) {
            await seekTo(Math.min(d - 1, t + Math.max(10, d * 0.05)));
            await frameShown(video);
            blob = await draw(video);
          }
        }
        if (blob) finish(null, { blob, duration: d });
        else finish(new Error('image vide'));
      } catch (err) {
        finish(err);
      }
    }, { once: true });
    document.body.append(video);
    video.src = src;
    try { video.load(); } catch (_) { /* rien */ }
  });
}

/** Abandonne les demandes pas encore commencées (changement de dossier). */
export function clearThumbQueue() {
  for (const kind of ['video', 'image']) {
    const dropped = queues[kind];
    queues[kind] = [];
    for (const job of dropped) job.resolvers.forEach((r) => r(null));
  }
}

/** Efface les vignettes enregistrées sur l'appareil (elles seront refaites). */
export async function clearThumbs() {
  clearThumbQueue();
  for (const url of urls.values()) URL.revokeObjectURL(url);
  urls.clear();
  missing.clear();
  await db.delRange('kv', keyRange());
}

/** Nombre de vignettes enregistrées (Réglages › Diagnostic). */
export async function thumbCount() {
  let n = 0;
  for (const [, value] of await db.entries('kv', keyRange())) if (asBlob(value)) n += 1;
  return n;
}

/** Renommage : la vignette enregistrée sur l'appareil suit le fichier (oldKey → newKey). */
export async function moveLocalThumb(oldKey, newKey) {
  if (oldKey === newKey) return;
  try {
    const value = await db.get('kv', oldKey);
    if (value === undefined || value === null) return;
    await db.put('kv', value, newKey);
    await db.del('kv', oldKey);
    if (urls.has(oldKey)) {
      const moved = urls.get(oldKey);
      urls.delete(oldKey);
      const replaced = urls.get(newKey);
      if (replaced && replaced !== moved) URL.revokeObjectURL(replaced);
      urls.delete(newKey);
      urls.set(newKey, moved);
    }
  } catch (_) { /* la vignette sera refaite */ }
}
