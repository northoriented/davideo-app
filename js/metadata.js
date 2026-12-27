/*
 * DAVidéo 2.2 — favoris (★) et étiquettes des vidéos, gardés sur l'appareil (IndexedDB « kv »).
 *
 * Clé : « meta|<profil>|<rel> » → { rel, fileid, fav, tags: [...], updatedAt }
 * Un alias « metafid|<profil>|<fileid> » gardait le chemin du temps de pCloud (identifiant stable) ;
 * kDrive en WebDAV n'a pas d'identifiant : les favoris suivent les renommages faits dans l'app.
 */

import { norm } from './ui.js';

const { db, profileKey } = self.DAV;

const PREFIX = 'meta|';
const FID_PREFIX = 'metafid|';
let data = null; // clé → valeur
let loading = null;
const listeners = new Set();

const keyOf = (settings, rel) => PREFIX + profileKey(settings) + '|' + rel;
const fidKey = (settings, fileid) => FID_PREFIX + profileKey(settings) + '|' + fileid;

function load() {
  if (!loading) {
    loading = db.entries('kv', IDBKeyRange.bound(PREFIX, PREFIX + '\uffff')).then((rows) => {
      data = new Map(rows);
    }).catch(() => { data = new Map(); });
  }
  return loading;
}

export function onMetadata(fn) {
  listeners.add(fn);
  return () => listeners.delete(fn);
}
const notify = () => listeners.forEach((fn) => { try { fn(); } catch (_) { /* vue fermée */ } });

const empty = (rel) => ({ rel, fileid: null, fav: false, tags: [] });

/** Charge les favoris et étiquettes (une fois). À attendre avant getMeta(). */
export const loadMetadata = () => load();

/** { fav, tags } d'une vidéo (après loadMetadata). */
export function getMeta(settings, item) {
  if (!data || !settings || !item) return empty(item && item.rel);
  return data.get(keyOf(settings, item.rel)) || empty(item.rel);
}

export const isFavorite = (settings, item) => !!getMeta(settings, item).fav;

async function write(settings, item, value) {
  const key = keyOf(settings, item.rel);
  const clean = { ...value, rel: item.rel, fileid: item.fileid || value.fileid || null, updatedAt: Date.now() };
  if (!clean.fav && !clean.tags.length) {
    data.delete(key);
    await db.del('kv', key).catch(() => {});
    if (clean.fileid) await db.del('kv', fidKey(settings, clean.fileid)).catch(() => {});
  } else {
    data.set(key, clean);
    await db.put('kv', clean, key).catch(() => {});
    if (clean.fileid) await db.put('kv', { rel: item.rel }, fidKey(settings, clean.fileid)).catch(() => {});
  }
  notify();
  return clean;
}

/** Ajoute ou retire la vidéo des favoris ; renvoie true si elle est désormais favorite. */
export async function toggleFavorite(settings, item, force) {
  await load();
  const cur = getMeta(settings, item);
  const fav = force === undefined ? !cur.fav : !!force;
  await write(settings, item, { ...cur, fav });
  return fav;
}

const cleanTag = (t) => String(t || '').trim().replace(/\s+/g, ' ').slice(0, 40);

/** Remplace les étiquettes de la vidéo (doublons ignorés, casse et accents compris). */
export async function setTags(settings, item, tags) {
  await load();
  const out = [];
  const seen = new Set();
  for (const t of tags || []) {
    const tag = cleanTag(t);
    if (!tag || seen.has(norm(tag))) continue;
    seen.add(norm(tag));
    out.push(tag);
  }
  return write(settings, item, { ...getMeta(settings, item), tags: out });
}

export async function addTag(settings, items, tag) {
  for (const item of items) {
    const cur = getMeta(settings, item);
    await setTags(settings, item, [...cur.tags, tag]);
  }
}

export async function removeTag(settings, items, tag) {
  for (const item of items) {
    const cur = getMeta(settings, item);
    await setTags(settings, item, cur.tags.filter((t) => norm(t) !== norm(tag)));
  }
}

/** Toutes les étiquettes utilisées dans la bibliothèque, triées, avec leur nombre de vidéos : [{ tag, count }]. */
export function getAllTags(settings) {
  if (!data || !settings) return [];
  const prefix = PREFIX + profileKey(settings) + '|';
  const counts = new Map();
  for (const [key, value] of data) {
    if (!key.startsWith(prefix) || !value) continue;
    for (const tag of value.tags || []) {
      const k = norm(tag);
      const cur = counts.get(k) || { tag, count: 0 };
      cur.count += 1;
      counts.set(k, cur);
    }
  }
  return Array.from(counts.values()).sort((a, b) => a.tag.localeCompare(b.tag, 'fr', { sensitivity: 'base' }));
}

/** Renommage ou déplacement : favoris et étiquettes suivent la vidéo. */
export async function followVideo(settings, fromRel, toRel) {
  if (!settings || fromRel === toRel) return;
  await load();
  const fromKey = keyOf(settings, fromRel);
  const value = data.get(fromKey);
  if (!value) return;
  data.delete(fromKey);
  await db.del('kv', fromKey).catch(() => {});
  await write(settings, { rel: toRel, fileid: value.fileid }, { ...value, rel: toRel });
}
