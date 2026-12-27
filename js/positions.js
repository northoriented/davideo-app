/*
 * DAVidéo 2.2 — progression de lecture : position, durée, « Vu ».
 *
 * Enregistrement dans le magasin « positions » d'IndexedDB :
 *   { id, profile, rel, fileid, position, duration, watched, updatedAt }
 *   id = profil + « | » + rel (même forme que les téléchargements).
 * Un second enregistrement, sous « f:<profil>|<fileid> », pointait vers le même contenu du temps de
 * pCloud ; kDrive en WebDAV n'a pas d'identifiant stable : la progression suit les renommages faits
 * dans l'app (followProgress).
 */

const { db, profileKey, fileId } = self.DAV;

const SAVE_EVERY = 5000; // ms entre deux enregistrements pendant la lecture
const MIN_POSITION = 5; // s : en deçà, rien à reprendre
const cache = new Map(); // id → enregistrement (ou null)
const listeners = new Set();
let loading = null;

const fidKey = (profile, fileid) => 'f:' + profile + '|' + fileid;

function loadAll() {
  if (!loading) {
    loading = db.getAll('positions').then((all) => {
      for (const rec of all || []) if (rec && rec.id && !String(rec.id).startsWith('f:')) cache.set(rec.id, rec);
    }).catch(() => {});
  }
  return loading;
}

/** Prévient quand une progression change (rel concerné, ou null pour tout). Renvoie la fonction de désabonnement. */
export function onProgress(fn) {
  listeners.add(fn);
  return () => listeners.delete(fn);
}
const notify = (rel) => listeners.forEach((fn) => { try { fn(rel); } catch (_) { /* vue fermée */ } });

/** Charge les progressions enregistrées (une fois), puis renvoie celle de la vidéo, ou null. */
export async function loadProgress(settings, item) {
  await loadAll();
  return getProgress(settings, item);
}

/** Progression connue (après loadProgress), ou null. */
export function getProgress(settings, item) {
  if (!settings || !item) return null;
  return cache.get(fileId(settings, item.rel)) || null;
}

/** Part regardée (0 à 1), ou 0. */
export function progressRatio(rec) {
  if (!rec || !rec.duration) return 0;
  return Math.min(1, Math.max(0, rec.position / rec.duration));
}

/** « Vu » : au moins 95 % regardés, ou 15 s restantes au plus pour une vidéo de plus d'une minute. */
export function isFinished(position, duration) {
  if (!(duration > 0)) return false;
  if (position / duration >= 0.95) return true;
  return duration > 60 && duration - position <= 15;
}

async function store(rec) {
  cache.set(rec.id, rec);
  await db.put('positions', rec).catch(() => {});
  if (rec.fileid) await db.put('positions', { ...rec, id: fidKey(rec.profile, rec.fileid), ref: rec.id }).catch(() => {});
}

async function erase(rec) {
  cache.delete(rec.id);
  await db.del('positions', rec.id).catch(() => {});
  if (rec.fileid) await db.del('positions', fidKey(rec.profile, rec.fileid)).catch(() => {});
}

/**
 * Enregistre la position de lecture. Une vidéo terminée est marquée « Vu » et repart du début.
 * Près du début (moins de 5 s) et jamais vue : l'enregistrement est effacé.
 */
export async function saveProgress(settings, item, position, duration) {
  if (!settings || !item || !(duration > 0) || !Number.isFinite(position)) return;
  await loadAll();
  const id = fileId(settings, item.rel);
  const prev = cache.get(id) || null;
  const finished = isFinished(position, duration);
  if (!finished && position < MIN_POSITION && !(prev && prev.watched)) {
    if (prev) { await erase(prev); notify(item.rel); }
    return;
  }
  const rec = {
    id,
    profile: profileKey(settings),
    rel: item.rel,
    fileid: item.fileid || (prev && prev.fileid) || null,
    position: finished ? 0 : Math.round(position * 10) / 10,
    duration: Math.round(duration * 10) / 10,
    watched: finished || !!(prev && prev.watched),
    updatedAt: Date.now(),
  };
  await store(rec);
  notify(item.rel);
}

/** Marque la vidéo comme vue ou non vue (la position est remise à zéro). */
export async function setWatched(settings, item, watched) {
  if (!settings || !item) return;
  await loadAll();
  const id = fileId(settings, item.rel);
  const prev = cache.get(id) || null;
  if (!watched) {
    if (prev) await erase(prev);
  } else {
    await store({
      id, profile: profileKey(settings), rel: item.rel, fileid: item.fileid || (prev && prev.fileid) || null,
      position: 0, duration: (prev && prev.duration) || 0, watched: true, updatedAt: Date.now(),
    });
  }
  notify(item.rel);
}

/** Oublie la position et l'état « Vu ». */
export const resetProgress = (settings, item) => setWatched(settings, item, false);

/** Position à reprendre au chargement (0 : depuis le début). */
export function resumeAt(settings, item, enabled) {
  if (!enabled) return 0;
  const rec = getProgress(settings, item);
  if (!rec || rec.watched || !(rec.position >= MIN_POSITION)) return 0;
  if (rec.duration && rec.position > rec.duration - 3) return 0;
  return rec.position;
}

/** Renommage ou déplacement : la progression suit la vidéo (aussi retrouvable par fileid). */
export async function followProgress(settings, fromRel, toRel) {
  if (!settings || fromRel === toRel) return;
  await loadAll();
  const fromId = fileId(settings, fromRel);
  let rec = cache.get(fromId) || null;
  if (!rec) {
    // Aucune progression enregistrée pour ce chemin : rien à faire.
    return;
  }
  const toId = fileId(settings, toRel);
  cache.delete(fromId);
  await db.del('positions', fromId).catch(() => {});
  await store({ ...rec, id: toId, rel: toRel, updatedAt: Date.now() });
  notify(toRel);
}

/** Retrouve une progression par identifiant de fichier (inutilisé avec kDrive : pas d'identifiant). */
export async function progressByFileid(settings, fileid) {
  if (!settings || !fileid) return null;
  const alias = await db.get('positions', fidKey(profileKey(settings), fileid)).catch(() => null);
  return alias ? { ...alias, id: alias.ref } : null;
}

export const SAVE_INTERVAL = SAVE_EVERY;
