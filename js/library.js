/* DAVidéo — bibliothèque : listes de dossiers (WebDAV du kDrive) et leur cache, tri, affiches associées. */

import { listFolder, listTree } from './drive.js';

const { db, profileKey, ROUTE, stem } = self.DAV;

/* ------------------------------------------------------------ listes en cache */

const memory = new Map();
const listingKey = (settings, rel) => profileKey(settings) + '|' + rel;

/** Dernière liste connue (mémoire, puis IndexedDB) ou null. */
export async function cachedListing(settings, rel) {
  const key = listingKey(settings, rel);
  if (memory.has(key)) return memory.get(key);
  try {
    const entry = await db.get('listings', key);
    if (entry) {
      memory.set(key, entry);
      return entry;
    }
  } catch (_) { /* IndexedDB indisponible : pas de cache */ }
  return null;
}

/** Interroge kDrive et met la liste en cache. */
export async function fetchListing(settings, rel, signal) {
  const items = await listFolder(rel, { signal });
  const entry = { key: listingKey(settings, rel), items, fetchedAt: Date.now(), v: 2 };
  memory.set(entry.key, entry);
  db.put('listings', entry).catch(() => {});
  return entry;
}

/** Oublie la liste enregistrée d'un dossier (après un renommage, un déplacement, une suppression). */
export async function forgetListing(settings, rel) {
  const key = listingKey(settings, rel);
  memory.delete(key);
  await db.del('listings', key).catch(() => {});
}

/** Listes enregistrées de cette bibliothèque : [{ rel, items, fetchedAt }]. */
export async function cachedListings(settings) {
  const prefix = profileKey(settings) + '|';
  let rows = [];
  try { rows = await db.getAll('listings'); } catch (_) { rows = []; }
  return rows.filter((e) => e && typeof e.key === 'string' && e.key.startsWith(prefix))
    .map((e) => ({ rel: e.key.slice(prefix.length), items: e.items || [], fetchedAt: e.fetchedAt }));
}

/**
 * Toute la bibliothèque d'un coup (une requête WebDAV « Depth: infinity ») : chaque dossier est mis
 * en cache comme s'il avait été ouvert. Renvoie { folders, videos }, ou lève une erreur si kDrive
 * refuse (l'appelant parcourt alors les dossiers un par un).
 */
export async function fetchTree(settings, signal) {
  const folders = await listTree({ signal });
  const fetchedAt = Date.now();
  let videos = 0;
  for (const [rel, items] of folders) {
    const entry = { key: listingKey(settings, rel), items, fetchedAt, v: 2 };
    memory.set(entry.key, entry);
    await db.put('listings', entry).catch(() => {});
    videos += items.filter((i) => i.kind === 'video').length;
  }
  return { folders: folders.size, videos };
}

export async function clearListingCache() {
  memory.clear();
  await db.clear('listings');
}

/* ----------------------------------------------------------------------- tri */

const collator = new Intl.Collator('fr', { numeric: true, sensitivity: 'base' });

/** Dossiers d'abord ; tri « naturel » des noms (Épisode 2 avant Épisode 10). */
export function sortItems(items, mode = 'name') {
  const byName = (a, b) => collator.compare(a.name, b.name);
  return items.slice().sort((a, b) => {
    if (a.isDir !== b.isDir) return a.isDir ? -1 : 1;
    if (mode === 'date') return (b.mtime - a.mtime) || byName(a, b);
    if (mode === 'size' && !a.isDir) return (b.size - a.size) || byName(a, b);
    return byName(a, b);
  });
}

/* ---------------------------------------------------------- affiches associées */

const ART_SUFFIXES = ['', '-poster', '-thumb', '-fanart', '-landscape', '.poster', '.thumb'];
const ART_EXTS = ['jpg', 'jpeg', 'png', 'webp', 'tbn'];

export function artworkIndex(items) {
  const index = new Map();
  for (const item of items) if (item.kind === 'image') index.set(item.name.toLowerCase(), item);
  return index;
}

/**
 * Image associée à une vidéo selon les conventions Kodi/Plex/Jellyfin (Film.jpg, Film-poster.jpg…) :
 * elle sert alors de vignette à la vidéo.
 */
export function findArtwork(index, video) {
  if (!index.size) return null;
  const base = stem(video.name).toLowerCase();
  for (const suffix of ART_SUFFIXES) {
    for (const ext of ART_EXTS) {
      const hit = index.get(base + suffix + '.' + ext);
      if (hit) return hit;
    }
  }
  return null;
}

/* ----------------------------------------------------------------------- URL */

/** Lecture par le service worker : copie de l'appareil, sinon relais vers le WebDAV du kDrive. */
export const streamUrl = (item) => ROUTE + 'f/' + item.rel + (item.size ? '?s=' + item.size : '');
export const offlineUrl = (rec) => ROUTE + 'o/' + encodeURIComponent(rec.id) + '/' + encodeURIComponent(rec.name);
