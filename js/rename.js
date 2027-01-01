/*
 * DAVidéo — « Renommer » : les fichiers cochés d'un dossier prennent un nom de 4 chiffres tirés au
 * hasard, sans changer d'extension (« BLOOM.mp4 » → « 4821.mp4 »). Tout est coché d'avance, sauf ce
 * qui porte déjà un nom de 4 chiffres.
 *
 * Sécurité, car rien ne doit jamais être perdu :
 *  - les fichiers qui accompagnent une vidéo (« BLOOM.fr.srt », « BLOOM.jpg », « BLOOM-poster.jpg »)
 *    prennent le même numéro qu'elle et se cochent avec elle : sous-titres et affiches restent associés ;
 *  - un numéro n'est retenu que si aucun élément du dossier ne porte déjà le nom obtenu, ni aucun nom
 *    d'origine mémorisé (il doit pouvoir être rétabli) ; chaque renommage vérifie encore que la
 *    destination est libre, puis demande au serveur de ne jamais écraser (WebDAV MOVE avec
 *    « Overwrite: F ») ;
 *  - un fichier à la fois ; le nom d'origine est mémorisé sur l'appareil après chaque renommage
 *    réussi, pour pouvoir le rétablir (« Annuler » pour ce renommage-là, ou plus tard tous les noms
 *    d'origine du dossier depuis la même feuille) ; « Arrêter » attend la fin du groupe en cours ;
 *  - rien n'est supprimé ; les sous-dossiers ne sont pas touchés.
 * Liste du dossier et renommages passent par le WebDAV du kDrive (identification enregistrée).
 */

import { h, icon, toast, plural, spinner, fadeWhenMore } from './ui.js';
import { listFolder, connected, startLogin } from './drive.js';
import { thumbKey, moveLocalThumb } from './thumbnails.js';
import { moveDuration } from './durations.js';
import { followVideo as followMeta } from './metadata.js';
import { followProgress } from './positions.js';

const { db, rootUrl, basicAuth, profileKey, fileId, parentOf, nameOf, displayDecode, stem, kindOf } = self.DAV;

const collator = new Intl.Collator('fr', { numeric: true, sensitivity: 'base' });
const MAX_GROUPS = 9000; // 10 000 numéros possibles : au-delà, trouver des noms libres devient incertain
const AFTER_STEM = /^[.\-_ ]/; // « BLOOM.fr.srt », « BLOOM-poster.jpg », « BLOOM_affiche.jpg », « BLOOM (VF).srt »
const FOUR = /^\d{4}$/;

export class RenameError extends Error {
  /** kind : 'exists' | 'notfound' | 'network' | 'auth' | 'readonly' | 'locked' | 'http' | 'too-many' | 'storage' */
  constructor(kind, message) {
    super(message);
    this.name = 'RenameError';
    this.kind = kind;
  }
}

const nfc = (s) => String(s).normalize('NFC');
const nameKey = (s) => nfc(s).toLowerCase();
const segOf = (rel) => rel.replace(/\/+$/, '').split('/').pop();
const folderLabel = (rel) => (rel ? nameOf(rel) : 'Bibliothèque');
const extSuffix = (name) => {
  const i = name.lastIndexOf('.');
  return i > 0 ? name.slice(i) : '';
};

/** 4 chiffres (0000 à 9999), tirage uniforme. Tests : self.DAVIDEO_TEST.renameDigits (nombres imposés). */
export function randomDigits() {
  const forced = self.DAVIDEO_TEST && self.DAVIDEO_TEST.renameDigits;
  if (Array.isArray(forced) && forced.length) return String(forced.shift()).padStart(4, '0');
  const a = new Uint32Array(1);
  do crypto.getRandomValues(a); while (a[0] >= 4294960000); // multiple de 10 000 : pas de biais
  return String(a[0] % 10000).padStart(4, '0');
}

/**
 * Plan de renommage des fichiers d'un dossier (liste complète : fichiers et sous-dossiers).
 * reserved : noms d'origine mémorisés pour ce dossier, jamais attribués (ils doivent pouvoir être rétablis).
 * Renvoie { groups, moves, total }. Un groupe (une vidéo et ses fichiers associés, ou un fichier seul) se
 * renomme d'un bloc : { stem, digits, numbered, members, moves }, numbered : nom déjà en 4 chiffres.
 * moves : [{ item, from, to, toName, group }] (from/to : segments encodés ; group : index du groupe).
 */
export function planRename(items, { random = randomDigits, reserved = [] } = {}) {
  const files = items.filter((i) => !i.isDir);
  const taken = items.map((i) => nfc(i.name)).concat(reserved.map(nfc));
  const used = new Set(taken.map(nameKey)); // aucun nom actuel ni d'origine ne peut être attribué
  // Un numéro par groupe, jamais repris d'un nom présent (« 0007.mp4 ») : sinon « 4821.jpg » d'un
  // fichier sans rapport passerait pour l'affiche de la vidéo « 4821.mp4 ».
  const usedDigits = new Set(taken.map(stem).filter((s) => FOUR.test(s)));
  const groups = [];
  const byStem = new Map();
  const add = (group, item, suffix) => {
    // Deux fichiers du groupe auraient le même nouveau nom (« Film.mp4 » et « Film.MP4 ») : groupe à part.
    if (group.members.some((m) => nameKey(m.suffix) === nameKey(suffix))) return false;
    group.members.push({ item, suffix });
    return true;
  };

  // Les vidéos de même nom (« Film.mp4 », « Film.mov ») partagent un numéro.
  for (const video of files) {
    if (video.kind !== 'video') continue;
    const name = nfc(video.name);
    const s = stem(name);
    const known = byStem.get(s);
    if (known && add(known, video, name.slice(s.length))) continue;
    const group = { stem: s, members: [] };
    add(group, video, name.slice(s.length));
    if (!known) byStem.set(s, group);
    groups.push(group);
  }

  // Fichiers associés : « nom de la vidéo » + séparateur ; le nom de vidéo le plus long l'emporte
  // (« Film-extra.jpg » va avec « Film-extra.mp4 », pas avec « Film.mp4 »).
  const videoGroups = Array.from(byStem.values()).sort((a, b) => b.stem.length - a.stem.length);
  for (const file of files) {
    if (file.kind === 'video') continue;
    const name = nfc(file.name);
    const owner = videoGroups.find((g) => name.length > g.stem.length
      && name.slice(0, g.stem.length).toLowerCase() === g.stem.toLowerCase()
      && AFTER_STEM.test(name.slice(g.stem.length)));
    if (owner && add(owner, file, name.slice(owner.stem.length))) continue;
    groups.push({ stem: null, members: [{ item: file, suffix: extSuffix(name) }] });
  }

  if (groups.length > MAX_GROUPS) {
    throw new RenameError('too-many', `Trop de fichiers dans ce dossier (${groups.length}) pour des noms de 4 chiffres.`);
  }
  for (const group of groups) {
    for (let tries = 0; ; tries += 1) {
      if (tries > 2000) throw new RenameError('too-many', 'Impossible de trouver assez de noms libres de 4 chiffres dans ce dossier.');
      const digits = random();
      if (usedDigits.has(digits)) continue;
      const names = group.members.map((m) => digits + m.suffix);
      if (names.some((n) => used.has(nameKey(n)))) continue;
      usedDigits.add(digits);
      group.digits = digits;
      group.members.forEach((m, i) => {
        m.to = names[i];
        used.add(nameKey(names[i]));
      });
      break;
    }
  }
  // Ordre de la liste de l'app ; dans un groupe, la ou les vidéos d'abord, puis leurs fichiers associés.
  const byName = (a, b) => collator.compare(a.item.name, b.item.name);
  for (const g of groups) g.members.sort((a, b) => (b.item.kind === 'video') - (a.item.kind === 'video') || byName(a, b));
  groups.sort((a, b) => byName(a.members[0], b.members[0]));
  groups.forEach((g, index) => {
    g.numbered = FOUR.test(g.stem !== null ? g.stem : stem(nfc(g.members[0].item.name)));
    g.moves = g.members.map((m) => ({
      item: m.item, from: segOf(m.item.rel), to: encodeURIComponent(m.to), toName: m.to, group: index,
    }));
  });
  const moves = groups.flatMap((g) => g.moves);
  return { groups, moves, total: moves.length };
}

/* ---------------------------------------------------------- WebDAV MOVE */

const authHeaders = (settings) => {
  const auth = basicAuth(settings);
  return auth ? { Authorization: auth } : {};
};

async function send(url, init) {
  try {
    return await fetch(url, { credentials: 'omit', cache: 'no-store', ...init });
  } catch (_) {
    if (navigator.onLine === false) throw new RenameError('network', 'Hors ligne : rien n’a été renommé.');
    let crossSite = false;
    try { crossSite = new URL(url).origin !== location.origin; } catch (__) { /* adresse invalide */ }
    throw new RenameError('network', crossSite
      ? 'Le serveur n’autorise pas le renommage depuis l’app (CORS : méthode MOVE, en-têtes Destination et Overwrite).'
      : 'Serveur injoignable. Vérifiez votre connexion.');
  }
}

/** L'élément existe-t-il sur le serveur ? (PROPFIND, Depth: 0) */
async function existsAt(settings, url) {
  const res = await send(url, { method: 'PROPFIND', headers: { ...authHeaders(settings), Depth: '0' } });
  if (res.body) res.body.cancel().catch(() => {});
  if (res.status === 404) return false;
  if (res.status === 207 || res.status === 200) return true;
  if (res.status === 401 || res.status === 403) throw new RenameError('auth', `Accès refusé par le serveur (${res.status}).`);
  throw new RenameError('http', `Vérification impossible (HTTP ${res.status}).`);
}

/** Renomme src en dst (adresses complètes) sans jamais écraser : destination vérifiée libre, puis MOVE « Overwrite: F ». */
export async function moveUrlSafe(settings, src, dst) {
  if (await existsAt(settings, dst)) throw new RenameError('exists', 'Un fichier porte déjà ce nom : rien n’a été écrasé.');
  const res = await send(src, { method: 'MOVE', headers: { ...authHeaders(settings), Destination: dst, Overwrite: 'F' } });
  if (res.body) res.body.cancel().catch(() => {});
  if (res.status === 201 || res.status === 204 || res.status === 200) return;
  switch (res.status) {
    case 412: throw new RenameError('exists', 'Un fichier porte déjà ce nom : rien n’a été écrasé.');
    case 404: throw new RenameError('notfound', 'Fichier introuvable sur le serveur (renommé ou supprimé entre-temps ?).');
    case 401:
    case 403: throw new RenameError('auth', `Le serveur refuse le renommage (${res.status}).`);
    case 405:
    case 501: throw new RenameError('readonly', 'Ce serveur ne permet pas de renommer (accès en lecture seule).');
    case 423: throw new RenameError('locked', 'Fichier verrouillé par une autre application.');
    default: throw new RenameError('http', `Renommage refusé par le serveur (HTTP ${res.status}).`);
  }
}

/** Renomme fromRel en toRel (chemins de la bibliothèque, encodés), sans jamais écraser. */
export function moveSafe(settings, fromRel, toRel) {
  const root = rootUrl(settings, document.baseURI);
  return moveUrlSafe(settings, root + fromRel, root + toRel);
}

/* ------------------------------------------------- noms d'origine (appareil) */

const undoKey = (settings, rel) => 'rename|' + profileKey(settings) + '|' + rel;

/** Noms d'origine mémorisés pour ce dossier : { entries: [{ from, to }] } (segments encodés). */
export async function loadUndo(settings, rel) {
  try {
    const value = await db.get('kv', undoKey(settings, rel));
    if (value && Array.isArray(value.entries)) return { entries: value.entries.slice() };
  } catch (_) { /* IndexedDB indisponible */ }
  return { entries: [] };
}

async function saveUndo(settings, rel, store) {
  if (store.entries.length) await db.put('kv', { at: Date.now(), entries: store.entries }, undoKey(settings, rel));
  else await db.del('kv', undoKey(settings, rel));
}

export const forgetUndo = (settings, rel) => db.del('kv', undoKey(settings, rel)).catch(() => {});

/** Un fichier déjà renommé garde son nom d'origine (deuxième renommage) : on ne note que le nouveau nom. */
function noteRename(store, fromSeg, toSeg) {
  const entry = store.entries.find((e) => e.to === fromSeg);
  if (entry) entry.to = toSeg;
  else store.entries.push({ from: fromSeg, to: toSeg });
}

/** Vignette enregistrée sur l'appareil et durée apprise suivent la vidéo renommée. Au mieux, sans erreur. */
async function followVideo(settings, folderRel, item, fromSeg, toSeg, ctx = null) {
  const fromRel = folderRel + fromSeg;
  const toRel = folderRel + toSeg;
  const meta = { size: (item && item.size) || 0, mtime: (item && item.mtime) || 0 };
  await moveLocalThumb(thumbKey(fileId(settings, fromRel), meta), thumbKey(fileId(settings, toRel), meta));
  moveDuration(settings, { rel: fromRel }, { rel: toRel });
  await followMeta(settings, fromRel, toRel).catch(() => {});
  await followProgress(settings, fromRel, toRel).catch(() => {});
  // 2.3 : la copie hors ligne (blocs, sous-titres enregistrés) suit aussi la vidéo.
  if (ctx && ctx.dm) {
    await ctx.dm.rekeyDownload(settings, fromRel, toRel, displayDecode(toSeg)).catch((err) => console.warn('Copie hors ligne non déplacée', err));
  }
}

/* ------------------------------------------------------------ exécution */

/** Téléchargements du dossier pas encore terminés (ils liraient encore les anciens noms). */
export function busyDownloads(ctx, rel) {
  const profile = profileKey(ctx.settings);
  return ctx.dm.list().filter((r) => r.profile === profile && parentOf(r.rel) === rel && r.status !== 'done');
}

/**
 * Renomme selon le plan, un fichier à la fois. Un arrêt demandé n'intervient qu'entre deux groupes : une
 * vidéo et ses fichiers associés gardent le même numéro. Renvoie { done, stopped, error, renamed }
 * (renamed : nouveaux noms, segments encodés, pour « Annuler » ce renommage-là).
 */
export async function renameAll(ctx, rel, moves, { onProgress = () => {}, shouldStop = () => false } = {}) {
  const settings = ctx.settings;
  const store = await loadUndo(settings, rel);
  const renamed = [];
  try {
    await db.put('kv', { at: Date.now(), entries: store.entries }, undoKey(settings, rel));
  } catch (_) {
    return { done: 0, stopped: false, renamed, error: new RenameError('storage', 'Impossible de mémoriser les noms d’origine sur cet appareil : rien n’a été renommé.') };
  }
  try {
    for (const [i, move] of moves.entries()) {
      const boundary = i === 0 || move.group === undefined || move.group !== moves[i - 1].group;
      if (boundary && shouldStop()) return { done: renamed.length, stopped: true, error: null, renamed };
      try {
        await moveSafe(settings, rel + move.from, rel + move.to);
      } catch (err) {
        return { done: renamed.length, stopped: false, error: err, renamed };
      }
      renamed.push(move.to);
      noteRename(store, move.from, move.to);
      try {
        await saveUndo(settings, rel, store);
      } catch (_) {
        return { done: renamed.length, stopped: false, renamed, error: new RenameError('storage', `Nom d’origine non mémorisé : « ${move.item.name} » s’appelle maintenant « ${move.toName} ».`) };
      }
      if (move.item.kind === 'video') await followVideo(settings, rel, move.item, move.from, move.to, ctx);
      onProgress(renamed.length, moves.length);
    }
    return { done: renamed.length, stopped: false, error: null, renamed };
  } finally {
    if (!store.entries.length) forgetUndo(settings, rel);
  }
}

/**
 * Rétablit les noms d'origine mémorisés pour ce dossier : tous, ou seulement ceux des fichiers
 * renommés en only (Set de nouveaux noms, segments encodés). Renvoie { done, total, problems, remaining }.
 */
export async function restoreNames(ctx, rel, { only = null, onProgress = () => {}, shouldStop = () => false } = {}) {
  const settings = ctx.settings;
  const store = await loadUndo(settings, rel);
  const todo = store.entries.filter((e) => !only || only.has(e.to)).reverse();
  const total = todo.length;
  let items = [];
  try { items = await listFolder(rel); } catch (_) { /* tailles inconnues : les vignettes seront refaites */ }
  const bySeg = new Map(items.map((i) => [segOf(i.rel), i]));
  const problems = [];
  let done = 0;
  for (const entry of todo) {
    if (shouldStop()) break;
    try {
      await moveSafe(settings, rel + entry.to, rel + entry.from);
    } catch (err) {
      problems.push({ entry, err });
      if (['network', 'auth', 'readonly'].includes(err.kind)) break;
      continue;
    }
    store.entries.splice(store.entries.indexOf(entry), 1);
    await saveUndo(settings, rel, store).catch(() => {});
    const item = bySeg.get(entry.to) || { kind: kindOf(displayDecode(entry.from), false) };
    if (item.kind === 'video') await followVideo(settings, rel, item, entry.to, entry.from, ctx);
    done += 1;
    onProgress(done, total);
  }
  return { done, total, problems, remaining: store.entries.length };
}

function restoreMessage(res) {
  if (!res.problems.length) return `${plural(res.done, 'nom d’origine rétabli', 'noms d’origine rétablis')}.`;
  const first = res.problems[0];
  return `${plural(res.done, 'nom rétabli', 'noms rétablis')}, ${plural(res.problems.length, 'non rétabli', 'non rétablis')} : « ${displayDecode(first.entry.from)} » — ${first.err.message}`;
}

/* ----------------------------------------------------------------- interface */

const errorLine = (text) => h('p', { class: 'error-line', role: 'alert' }, icon('alert'), text);
const okLine = (text) => h('p', { class: 'ok-line' }, icon('check'), text);

/** Bouton « Renommer » proposé (le mot de passe WebDAV est demandé dans la feuille s'il manque). */
export const renameAvailable = (ctx) => !!ctx.settings;

/** Bouton « Renommer » de l'en-tête des vidéos d'un dossier. onDone : liste à relire. */
export function renameButton(ctx, rel, { onDone = () => {} } = {}) {
  return h('button', {
    class: 'rename-btn', type: 'button', 'aria-label': 'Renommer des fichiers de ce dossier avec 4 chiffres au hasard', 'data-online-only': '',
    onclick: () => openRenameSheet(ctx, rel, { onDone }),
  }, icon('shuffle'), h('span', null, 'Renommer'));
}

/** « Annuler » du message de fin : rétablit les noms d'origine des fichiers de ce renommage-là (only). */
async function restoreFromToast(ctx, rel, onDone, only) {
  const busy = busyDownloads(ctx, rel);
  if (busy.length) {
    toast(`Téléchargement en cours dans ce dossier (« ${busy[0].name} ») : rétablissez les noms une fois terminé, depuis « Renommer ».`, { duration: 8000 });
    return;
  }
  const closeWait = toast('Rétablissement des noms d’origine…', { duration: 0 });
  const res = await restoreNames(ctx, rel, { only });
  closeWait();
  onDone();
  toast(restoreMessage(res), { duration: res.problems.length ? 10000 : 4000 });
}

/**
 * Liste à cocher du plan : une case par groupe (une vidéo et ses fichiers associés se renomment ensemble).
 * Cochés d'avance : tout, sauf les noms déjà en 4 chiffres. onRun reçoit les renommages cochés.
 */
function renamePicker(plan, onRun) {
  const rows = plan.groups.map((group) => {
    const extra = group.moves.length - 1;
    const box = h('input', {
      type: 'checkbox', class: 'rename-check',
      'aria-label': group.moves[0].item.name + (extra ? ` et ${plural(extra, 'fichier associé', 'fichiers associés')}` : ''),
    });
    box.checked = !group.numbered;
    const li = h('li', null, h('label', { class: 'rename-pick' }, box,
      h('span', { class: 'rename-lines' }, group.moves.map((m) => h('span', { class: 'rename-line' },
        h('span', { class: 'rename-from' }, m.item.name),
        h('span', { class: 'rename-arrow', 'aria-hidden': 'true' }, '→'),
        h('span', { class: 'rename-to' }, m.toName))))));
    return { group, box, li };
  });
  const count = h('span', { class: 'rename-count', 'aria-live': 'polite' });
  const toggle = h('button', { class: 'chip-btn rename-toggle', type: 'button' });
  const go = h('button', { class: 'btn primary wide rename-go', type: 'button' });
  const chosen = () => rows.filter((r) => r.box.checked);
  const sync = () => {
    const picked = chosen();
    const files = picked.reduce((n, r) => n + r.group.moves.length, 0);
    for (const r of rows) r.li.classList.toggle('off', !r.box.checked);
    count.textContent = `${plural(files, 'fichier coché', 'fichiers cochés')} sur ${plan.total}`;
    toggle.textContent = picked.length === rows.length ? 'Tout décocher' : 'Tout cocher';
    go.textContent = files ? `Renommer ${plural(files, 'fichier', 'fichiers')}` : 'Aucun fichier coché';
    go.disabled = !files;
  };
  toggle.addEventListener('click', () => {
    const check = chosen().length !== rows.length;
    for (const r of rows) r.box.checked = check;
    sync();
  });
  go.addEventListener('click', () => {
    const moves = chosen().flatMap((r) => r.group.moves);
    if (moves.length) onRun(moves);
  });
  const list = fadeWhenMore(h('ul', { class: 'rename-list', 'aria-label': 'Fichiers à renommer' }, rows.map((r) => r.li)));
  list.addEventListener('change', sync);
  sync();
  return [h('div', { class: 'rename-bar' }, count, toggle), list, go];
}

/** Feuille « Renommer au hasard » : fichiers à cocher, aperçu, progression, noms d'origine. */
export function openRenameSheet(ctx, rel, { onDone = () => {} } = {}) {
  if (document.querySelector('.sheet-backdrop')) return;
  let settings = ctx.settings;
  const prevFocus = document.activeElement;
  let running = false;
  let stopRequested = false;

  const content = h('div', { class: 'rename-content' }, spinner());
  const closeButton = h('button', { class: 'icon-btn', type: 'button', 'aria-label': 'Fermer', onclick: () => close() }, icon('close'));
  const sheet = h('div', { class: 'sheet sheet-small rename-sheet', role: 'dialog', 'aria-modal': 'true', 'aria-labelledby': 'sheet-title' },
    h('div', { class: 'sheet-head' }, h('h2', { class: 'sheet-title', id: 'sheet-title' }, 'Renommer au hasard'), closeButton),
    h('p', { class: 'sheet-dest' }, icon('folder'), h('span', null, 'Dans « ', h('strong', null, folderLabel(rel)), ' »')),
    content);
  const backdrop = h('div', { class: 'sheet-backdrop', onclick: (e) => { if (e.target === backdrop) close(); } }, sheet);
  const onKey = (e) => { if (e.key === 'Escape') close(); };
  function close() {
    if (running) return; // pendant le renommage : bouton « Arrêter »
    document.removeEventListener('keydown', onKey);
    backdrop.classList.add('out');
    setTimeout(() => backdrop.remove(), 200);
    if (prevFocus && prevFocus.focus) prevFocus.focus();
  }
  document.addEventListener('keydown', onKey);
  document.body.append(backdrop);
  prepare();

  async function prepare(notice) {
    if (!connected()) {
      content.replaceChildren(
        h('p', { class: 'help' }, 'Connectez-vous à kDrive pour renommer les fichiers de ce dossier.'),
        h('button', { class: 'btn primary wide', type: 'button', onclick: () => startLogin(location.hash) }, 'Se connecter à kDrive'));
      return;
    }
    settings = ctx.settings;
    content.replaceChildren(spinner());
    let items;
    try {
      items = await listFolder(rel);
    } catch (err) {
      content.replaceChildren(errorLine((err && err.message) || String(err)));
      return;
    }
    const undo = await loadUndo(settings, rel);
    const busy = busyDownloads(ctx, rel);
    const parts = [notice || null];
    if (busy.length) {
      parts.push(errorLine(`Un téléchargement de ce dossier n’est pas terminé (« ${busy[0].name} ») : laissez-le finir ou supprimez-le dans Téléchargements, puis recommencez.`));
      content.replaceChildren(...parts.filter(Boolean));
      return;
    }
    let plan = null;
    try {
      // Noms d'origine mémorisés : jamais attribués, pour pouvoir toujours les rétablir.
      plan = planRename(items, { reserved: undo.entries.map((e) => displayDecode(e.from)) });
    } catch (err) {
      parts.push(errorLine((err && err.message) || String(err)));
    }
    if (plan && !plan.total) parts.push(h('p', { class: 'help' }, 'Aucun fichier à renommer dans ce dossier.'));
    if (plan && plan.total) {
      const companions = plan.groups.some((g) => g.stem !== null && g.members.some((m) => m.item.kind !== 'video'));
      const numbered = plan.groups.some((g) => g.numbered);
      const offline = ctx.dm.list().some((r) => r.profile === profileKey(settings) && parentOf(r.rel) === rel);
      parts.push(
        h('p', { class: 'help' }, 'Les fichiers cochés prennent un nom de 4 chiffres tiré au hasard, sans changer d’extension.'
          + (companions ? ' Une vidéo emmène ses sous-titres et images : même case, même numéro.' : '')
          + (numbered ? ' Les noms déjà en 4 chiffres ne sont pas cochés.' : '')
          + ' Rien n’est supprimé ni écrasé ; les noms d’origine sont mémorisés sur cet appareil pour pouvoir les rétablir.'),
        offline ? h('p', { class: 'help' }, 'Les vidéos déjà téléchargées sur cet appareil gardent leur ancien nom dans Téléchargements.') : null,
        ...renamePicker(plan, run));
    }
    if (undo.entries.length) {
      parts.push(
        h('h3', { class: 'sheet-subtitle' }, 'Noms d’origine'),
        h('p', { class: 'help' }, `${plural(undo.entries.length, 'nom d’origine mémorisé', 'noms d’origine mémorisés')} sur cet appareil pour ce dossier.`),
        h('button', { class: 'btn wide rename-restore', type: 'button', onclick: () => restore(undo.entries.length) }, 'Rétablir les noms d’origine'),
        h('button', {
          class: 'btn wide rename-forget', type: 'button',
          onclick: async () => {
            if (!confirm('Oublier les noms d’origine de ce dossier ? Ils ne pourront plus être rétablis.')) return;
            await forgetUndo(settings, rel);
            prepare(okLine('Noms d’origine oubliés.'));
          },
        }, 'Oublier les noms d’origine'));
    }
    content.replaceChildren(...parts.filter(Boolean));
  }

  /** Progression commune au renommage et au rétablissement. */
  async function withProgress(verb, total, task) {
    running = true;
    stopRequested = false;
    closeButton.disabled = true;
    const bar = h('i', { style: 'width:0%' });
    const label = h('p', { class: 'help', 'aria-live': 'polite' }, `${verb}… 0 / ${total}`);
    const stop = h('button', {
      class: 'btn wide', type: 'button',
      onclick: () => { stopRequested = true; stop.disabled = true; stop.textContent = 'Arrêt en cours…'; },
    }, 'Arrêter');
    content.replaceChildren(label, h('span', { class: 'meter' }, bar), stop);
    try {
      return await task({
        onProgress: (n, of) => { label.textContent = `${verb}… ${n} / ${of}`; bar.style.width = Math.round((100 * n) / Math.max(1, of)) + '%'; },
        shouldStop: () => stopRequested,
      });
    } finally {
      running = false;
      closeButton.disabled = false;
      onDone();
    }
  }

  async function run(moves) {
    const res = await withProgress('Renommage', moves.length, (opts) => renameAll(ctx, rel, moves, opts));
    if (!res.error && !res.stopped) {
      close();
      const only = new Set(res.renamed); // « Annuler » : ce renommage-là seulement
      toast(`${plural(res.done, 'fichier renommé', 'fichiers renommés')}.`, {
        action: 'Annuler', duration: 10000, onAction: () => restoreFromToast(ctx, rel, onDone, only),
      });
      return;
    }
    const counted = plural(res.done, 'fichier renommé', 'fichiers renommés');
    prepare(res.error ? errorLine(`Arrêt après ${counted} : ${res.error.message}`) : okLine(`Arrêté : ${counted}.`));
  }

  async function restore(total) {
    const res = await withProgress('Rétablissement', total, (opts) => restoreNames(ctx, rel, opts));
    if (!res.problems.length && !res.remaining) {
      close();
      toast(restoreMessage(res));
      return;
    }
    prepare(res.problems.length ? errorLine(restoreMessage(res)) : okLine(restoreMessage(res)));
  }
}
