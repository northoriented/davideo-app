/*
 * DAVidéo 3 — gestion des fichiers et dossiers sur kDrive (WebDAV) : renommer, déplacer,
 * envoyer dans la corbeille de kDrive, menu d'actions (⋯).
 *
 * Sécurité :
 *  - renommage et déplacement se font par MOVE « Overwrite: F » : kDrive refuse si le nom est déjà
 *    pris dans le dossier de destination, rien n'est jamais écrasé ;
 *  - un dossier ne peut pas être déplacé dans lui-même ni dans l'un de ses sous-dossiers ;
 *  - les fichiers qui accompagnent une vidéo (sous-titres « Film.fr.srt », affiches « Film.jpg »,
 *    « Film-poster.jpg ») sont renommés ou déplacés avec elle ;
 *  - tout ce qui est gardé sur l'appareil suit : copie hors ligne (blocs et sous-titres), vignette,
 *    durée, position de lecture, favoris et étiquettes ;
 *  - supprimer = envoyer dans la corbeille de kDrive (DELETE WebDAV), d'où l'élément se restaure
 *    depuis l'app ou le site kDrive. L'ancienne corbeille de DAVidéo (dossier caché
 *    .davideo-corbeille, jusqu'à la 3.0.1) se vide depuis la feuille « Corbeille ».
 */

import { h, icon, toast, plural, fmtBytes, fmtDateTime, spinner, fadeWhenMore } from './ui.js';
import { listFolder, renameFile, renameFolder, trashItem, listLegacyTrash, restoreLegacy, sendLegacyToTrash, tidyLegacyTrash, trashPage, createFolder, connected } from './drive.js';
import { fetchListing, forgetListing, cachedListings, artworkIndex, findArtwork } from './library.js';
import { findSubtitles } from './subtitles.js';
import { thumbKey, moveLocalThumb } from './thumbnails.js';
import { moveDuration } from './durations.js';
import { isFavorite, toggleFavorite, followVideo as followMeta } from './metadata.js';
import { getProgress, setWatched, followProgress } from './positions.js';
import { openSheet, openTagsSheet } from './sheets.js';
import { nameProblem } from './new-folder.js';
import { enoughSpace } from './components.js';

const { db, fileId, parentOf, nameOf, stem, extOf, segments, displayDecode, profileKey } = self.DAV;
const LEGACY_TRASH_NAME = '.davideo-corbeille';

const errorLine = (text) => h('p', { class: 'error-line', role: 'alert' }, icon('alert'), text);
const folderLabel = (rel) => (rel ? nameOf(rel) : 'Bibliothèque');
const folderPathLabel = (rel) => ['Bibliothèque', ...segments(rel).map(displayDecode)].join(' › ');

export const fileOpsAvailable = (ctx) => !!(ctx.settings && connected());

/* ------------------------------------------------------------ fichiers associés */

/** Sous-titres et affiches qui accompagnent une vidéo dans la liste de son dossier. */
export function companionsOf(items, video) {
  const out = [];
  const seen = new Set();
  for (const sub of findSubtitles(items, video)) {
    const item = items.find((i) => i.rel === sub.rel);
    if (item && !seen.has(item.rel)) { seen.add(item.rel); out.push(item); }
  }
  const art = findArtwork(artworkIndex(items), video);
  if (art && !seen.has(art.rel)) { seen.add(art.rel); out.push(art); }
  const base = stem(video.name).toLowerCase();
  for (const item of items) {
    if (item.isDir || item.kind !== 'image' || seen.has(item.rel)) continue;
    const name = item.name.toLowerCase();
    if (name.length > base.length && name.startsWith(base) && /^[-._ ]/.test(name.slice(base.length))) {
      seen.add(item.rel);
      out.push(item);
    }
  }
  return out;
}

/* ------------------------------------------------------------ suivi sur l'appareil */

/** Noms d'origine du renommage en 4 chiffres : oubliés quand le fichier change de nom ou de dossier. */
async function forgetUndoEntry(settings, folderRel, fromSeg) {
  const key = 'rename|' + profileKey(settings) + '|' + folderRel;
  try {
    const store = await db.get('kv', key);
    if (!store || !Array.isArray(store.entries)) return;
    const next = store.entries.filter((e) => e.to !== fromSeg);
    if (next.length === store.entries.length) return;
    if (next.length) await db.put('kv', { ...store, entries: next }, key); else await db.del('kv', key);
  } catch (_) { /* au mieux */ }
}

/** Oublie les listes en cache d'un dossier et de tous ses sous-dossiers. */
async function forgetSubtreeListings(settings, folderRel) {
  const cached = await cachedListings(settings).catch(() => []);
  for (const entry of cached) {
    if (entry.rel === folderRel || entry.rel.startsWith(folderRel)) {
      await forgetListing(settings, entry.rel);
    }
  }
}

/** Fait suivre à un élément tout ce qui est gardé sur l'appareil. Au mieux. */
async function followItem(ctx, item, fromRel, toRel, toName) {
  const settings = ctx.settings;
  const fromFolder = parentOf(fromRel);
  await forgetUndoEntry(settings, fromFolder, fromRel.slice(fromFolder.length));
  if (item.isDir) {
    await forgetSubtreeListings(settings, fromRel);
    await ctx.dm.rekeyFolder(settings, fromRel, toRel).catch((err) => console.warn('Copies hors ligne non déplacées', err));
    return;
  }
  if (item.kind !== 'video') return;
  const meta = { size: item.size || 0, mtime: item.mtime || 0 };
  await moveLocalThumb(thumbKey(fileId(settings, fromRel), meta), thumbKey(fileId(settings, toRel), meta)).catch(() => {});
  moveDuration(settings, { rel: fromRel }, { rel: toRel });
  await followMeta(settings, fromRel, toRel).catch(() => {});
  await followProgress(settings, fromRel, toRel).catch(() => {});
  await ctx.dm.rekeyDownload(settings, fromRel, toRel, toName).catch((err) => console.warn('Copie hors ligne non déplacée', err));
}

async function refreshFolders(ctx, rels) {
  for (const rel of new Set(rels)) {
    await forgetListing(ctx.settings, rel);
    await fetchListing(ctx.settings, rel).catch(() => {});
  }
}

/* ------------------------------------------------------------ opérations */

/** Renomme un élément (et, pour une vidéo, ses sous-titres et affiches). Renvoie { companions, warnings, toRel }. */
export async function renameItem(ctx, item, newName, siblings) {
  const folder = parentOf(item.rel);
  const toRel = folder + encodeURIComponent(newName) + (item.isDir ? '/' : '');
  const warnings = [];
  if (item.isDir) await renameFolder(null, { destRel: folder, toName: newName, fromRel: item.rel });
  else await renameFile(null, { destRel: folder, toName: newName, fromRel: item.rel });
  await followItem(ctx, item, item.rel, toRel, newName);
  let companions = 0;
  if (!item.isDir && item.kind === 'video' && siblings) {
    const oldStem = stem(item.name);
    const newStem = stem(newName);
    for (const c of companionsOf(siblings, item)) {
      const cName = newStem + c.name.slice(oldStem.length);
      try {
        await renameFile(null, { destRel: folder, toName: cName, fromRel: c.rel });
        await followItem(ctx, c, c.rel, folder + encodeURIComponent(cName), cName);
        companions += 1;
      } catch (err) {
        warnings.push(`« ${c.name} » n’a pas été renommé : ${err.message}`);
      }
    }
  }
  await refreshFolders(ctx, [folder]);
  return { companions, warnings, toRel };
}

/**
 * Déplace des éléments (vidéos et/ou dossiers) vers destRel. Chaque vidéo emporte ses sous-titres et affiches.
 * entries : [{ item, siblings }]. Renvoie { done, failed: [{ item, error }], stopped }.
 */
export async function moveItems(ctx, entries, destRel, { onProgress = () => {}, shouldStop = () => false } = {}) {
  const failed = [];
  let done = 0;
  const touched = new Set([destRel]);
  for (const [i, entry] of entries.entries()) {
    if (shouldStop()) break;
    const { item, siblings } = entry;
    const from = parentOf(item.rel);
    const group = [item];
    if (!item.isDir && item.kind === 'video' && siblings) group.push(...companionsOf(siblings, item));
    try {
      if (from === destRel) throw new Error('Déjà dans ce dossier.');
      if (item.isDir && (destRel === item.rel || destRel.startsWith(item.rel))) {
        throw new Error('Un dossier ne peut pas être déplacé dans lui-même.');
      }
      for (const [k, g] of group.entries()) {
        const toRel = destRel + encodeURIComponent(g.name) + (g.isDir ? '/' : '');
        try {
          if (g.isDir) await renameFolder(null, { destRel, toName: g.name, fromRel: g.rel });
          else await renameFile(null, { destRel, toName: g.name, fromRel: g.rel });
          await followItem(ctx, g, g.rel, toRel, g.name);
        } catch (err) {
          if (k === 0) throw err;
          failed.push({ item: g, error: err });
        }
      }
      done += 1;
      touched.add(from);
    } catch (err) {
      failed.push({ item, error: err });
      if (err && (err.kind === 'auth' || err.kind === 'network')) break;
    }
    onProgress(i + 1, entries.length);
  }
  await refreshFolders(ctx, touched);
  return { done, failed, stopped: done + failed.length < entries.length };
}

/** Envoie des vidéos (avec leurs fichiers associés) et/ou des dossiers dans la corbeille de kDrive. */
export async function trashItems(ctx, entries, { onProgress = () => {}, shouldStop = () => false } = {}) {
  const failed = [];
  let done = 0;
  let stopped = false;
  const touched = new Set();
  for (const [i, entry] of entries.entries()) {
    if (shouldStop()) { stopped = true; break; }
    const { item, siblings } = entry;
    try {
      if (item.isDir) {
        await trashItem(item);
        await forgetSubtreeListings(ctx.settings, item.rel);
      } else {
        await trashItem(item);
        if (item.kind === 'video' && siblings) {
          for (const c of companionsOf(siblings, item)) {
            try { await trashItem(c); } catch (err) { failed.push({ item: c, error: err }); }
          }
        }
      }
      done += 1;
      touched.add(parentOf(item.rel));
    } catch (err) {
      failed.push({ item, error: err });
      if (err && (err.kind === 'auth' || err.kind === 'network')) break;
    }
    onProgress(i + 1, entries.length);
  }
  await refreshFolders(ctx, touched);
  return { done, failed, stopped };
}

/* ------------------------------------------------------------ interface */

/** Progression d'une opération par lot, avec « Arrêter ». */
function progressView(content, verb, total) {
  let stopRequested = false;
  const bar = h('i');
  const label = h('p', { class: 'help', 'aria-live': 'polite' }, `${verb}… 0 / ${total}`);
  const stop = h('button', { class: 'btn wide', type: 'button', onclick: () => { stopRequested = true; stop.disabled = true; stop.textContent = 'Arrêt en cours…'; } }, 'Arrêter');
  content.replaceChildren(label, h('span', { class: 'meter' }, bar), stop);
  return {
    onProgress: (n, of) => { label.textContent = `${verb}… ${n} / ${of}`; bar.style.width = Math.round((100 * n) / Math.max(1, of)) + '%'; },
    shouldStop: () => stopRequested,
  };
}

/** « 2 vidéos déplacées », « 1 dossier mis dans la corbeille de kDrive »… (where : complément après le participe). */
function resultText(entries, verbMasc, verbFem, res, where = '') {
  const onlyVideos = entries.every((e) => !e.item.isDir);
  const onlyFolders = entries.every((e) => e.item.isDir);
  const plur = (verb) => (verb.endsWith('s') ? verb : verb + 's'); // « mis » reste « mis »
  let text = onlyVideos
    ? plural(res.done, 'vidéo ' + verbFem + where, 'vidéos ' + verbFem + 's' + where)
    : onlyFolders
      ? plural(res.done, 'dossier ' + verbMasc + where, 'dossiers ' + plur(verbMasc) + where)
      : plural(res.done, 'élément ' + verbMasc + where, 'éléments ' + plur(verbMasc) + where);
  if (res.stopped) text = 'Arrêté : ' + text;
  if (res.failed.length) text += `, ${plural(res.failed.length, 'échec', 'échecs')} — « ${res.failed[0].item.name} » : ${res.failed[0].error.message}`;
  return text + '.';
}

/** Feuille « Renommer » pour une vidéo ou un dossier. */
export function openRenameSheet(ctx, item, siblings, { onDone = () => {} } = {}) {
  if (document.querySelector('.sheet-backdrop')) return;
  const isDir = !!item.isDir;
  const ext = isDir ? '' : (extOf(item.name) ? '.' + extOf(item.name) : '');
  const base = ext ? item.name.slice(0, -ext.length) : item.name;
  const input = h('input', { type: 'text', autocomplete: 'off', autocorrect: 'off', spellcheck: 'false', enterkeyhint: 'done', maxlength: '200' });
  input.value = base;
  const keepExt = h('input', { type: 'checkbox', class: 'switch', role: 'switch' });
  keepExt.checked = true;
  const companions = !isDir && item.kind === 'video' && siblings ? companionsOf(siblings, item) : [];
  const status = h('div', { class: 'form-status', 'aria-live': 'polite' });
  const submit = h('button', { class: 'btn primary wide', type: 'submit' }, 'Renommer');
  const content = h('div');
  const close = openSheet(isDir ? 'Renommer le dossier' : 'Renommer', content, { small: true });
  const extLabel = ext ? h('span', { class: 'rename-ext' }, ext) : null;
  const form = h('form', { class: 'sheet-form', novalidate: true },
    h('p', { class: 'sheet-dest' }, icon(isDir ? 'folder' : 'film'), h('span', null, h('strong', null, item.name))),
    h('div', { class: 'list form' },
      h('label', { class: 'field' }, h('span', { class: 'field-label' }, 'Nouveau nom'), h('span', { class: 'rename-field' }, input, extLabel)),
      ext ? h('label', { class: 'row' }, h('span', { class: 'row-body' }, h('span', { class: 'row-title' }, 'Garder l’extension ' + ext)), keepExt) : null),
    companions.length ? h('p', { class: 'help' }, `${plural(companions.length, 'fichier associé', 'fichiers associés')} (${companions.map((c) => c.name).join(', ')}) suivront le nouveau nom.`) : null,
    status, submit);
  content.append(form);
  keepExt.addEventListener('change', () => { if (extLabel) extLabel.hidden = !keepExt.checked; });
  requestAnimationFrame(() => { input.focus(); input.select(); });

  form.addEventListener('submit', async (e) => {
    e.preventDefault();
    let name = input.value.trim().normalize('NFC');
    if (ext && keepExt.checked && !name.toLowerCase().endsWith(ext.toLowerCase())) name += ext;
    const problem = nameProblem(name, (siblings || []).filter((i) => i.rel !== item.rel));
    if (problem) { status.replaceChildren(errorLine(problem.replace('Saisissez un nom de dossier.', 'Saisissez un nom.'))); return; }
    if (name === item.name) { close(); return; }
    submit.disabled = true;
    submit.textContent = 'Renommage…';
    try {
      const res = await renameItem(ctx, item, name, siblings);
      close();
      toast(`« ${item.name} » s’appelle maintenant « ${name} ».` + (res.companions ? ` ${plural(res.companions, 'fichier associé renommé', 'fichiers associés renommés')}.` : ''));
      for (const w of res.warnings) toast(w, { duration: 7000 });
      onDone(res.toRel);
    } catch (err) {
      status.replaceChildren(errorLine((err && err.message) || String(err)));
      submit.disabled = false;
      submit.textContent = 'Renommer';
    }
  });
}

/**
 * Choix d'un dossier de destination, en parcourant la bibliothèque. « Nouveau dossier » possible.
 * exclude : dossier d'origine quand tout y est déjà.
 * blockedSubtrees : dossiers déplacés (interdit d'entrer dedans ou d'y déplacer).
 */
export function openFolderPicker(ctx, { title = 'Déplacer vers', action = 'Déplacer ici', exclude = [], blockedSubtrees = [], onPick }) {
  const content = h('div', { class: 'folder-picker' });
  const close = openSheet(title, content);
  const inBlocked = (r) => blockedSubtrees.some((b) => r === b || r.startsWith(b));
  const excluded = (r) => exclude.includes(r) || inBlocked(r);

  async function show(rel) {
    content.replaceChildren(spinner());
    let items;
    try {
      items = await listFolder(rel);
    } catch (err) {
      content.replaceChildren(errorLine(err.message), h('button', { class: 'btn wide', type: 'button', onclick: () => show(rel) }, 'Réessayer'));
      return;
    }
    if (!content.isConnected) return;
    const folders = items.filter((i) => i.isDir).sort((a, b) => a.name.localeCompare(b.name, 'fr', { numeric: true }));
    const choose = h('button', { class: 'btn primary wide', type: 'button', disabled: excluded(rel), onclick: () => { close(); onPick(rel); } },
      inBlocked(rel) ? 'Destination impossible' : excluded(rel) ? 'Déjà dans ce dossier' : `${action} : « ${folderLabel(rel)} »`);
    const newButton = h('button', { class: 'btn wide', type: 'button', onclick: () => newFolderHere(rel, items) }, icon('plus'), 'Nouveau dossier');
    content.replaceChildren(
      h('div', { class: 'picker-head' },
        rel ? h('button', { class: 'chip-btn', type: 'button', onclick: () => show(parentOf(rel)) }, '‹ Dossier parent') : null,
        h('span', { class: 'picker-path' }, folderPathLabel(rel))),
      fadeWhenMore(h('div', { class: 'list picker-list' }, folders.length ? folders.map((f) => h('button', {
        class: 'row link', type: 'button', disabled: inBlocked(f.rel), onclick: () => show(f.rel),
      }, h('span', { class: 'row-icon folder' }, icon('folder')), h('span', { class: 'row-body' }, h('span', { class: 'row-title' }, f.name)), icon('chevron', 'row-chevron')))
        : [h('p', { class: 'help picker-empty' }, 'Aucun sous-dossier.')])),
      newButton,
      choose);

    function newFolderHere(parentRel, siblings) {
      const input = h('input', { type: 'text', placeholder: 'Nom du dossier', autocomplete: 'off', maxlength: '200' });
      const status = h('div', { class: 'form-status' });
      const create = h('button', { class: 'btn primary', type: 'submit' }, 'Créer');
      const form = h('form', { class: 'picker-new', novalidate: true }, h('div', { class: 'tag-new' }, input, create), status);
      form.addEventListener('submit', async (e) => {
        e.preventDefault();
        const name = input.value.trim().normalize('NFC');
        const problem = nameProblem(name, siblings);
        if (problem) { status.replaceChildren(errorLine(problem)); return; }
        create.disabled = true;
        try {
          const { rel: newRel } = await createFolder(parentRel, name);
          await fetchListing(ctx.settings, parentRel).catch(() => {});
          show(newRel);
        } catch (err) {
          status.replaceChildren(errorLine(err.message));
          create.disabled = false;
        }
      });
      newButton.replaceWith(form);
      input.focus();
    }
  }
  show('');
  return close;
}

/** Déplace un ou plusieurs éléments (vidéos et/ou dossiers). entries : [{ item, siblings }]. */
export function startMove(ctx, entries, { onDone = () => {} } = {}) {
  if (!entries.length || document.querySelector('.sheet-backdrop')) return;
  const origins = new Set(entries.map((e) => parentOf(e.item.rel)));
  const blockedSubtrees = entries.filter((e) => e.item.isDir).map((e) => e.item.rel);
  const onlyVideos = entries.every((e) => !e.item.isDir);
  const onlyFolders = entries.every((e) => e.item.isDir);
  const title = entries.length === 1
    ? `Déplacer « ${entries[0].item.name} » vers…`
    : `Déplacer ${plural(entries.length, onlyVideos ? 'vidéo' : onlyFolders ? 'dossier' : 'élément', onlyVideos ? 'vidéos' : onlyFolders ? 'dossiers' : 'éléments')} vers…`;
  openFolderPicker(ctx, {
    title,
    exclude: origins.size === 1 ? Array.from(origins) : [],
    blockedSubtrees,
    onPick: async (destRel) => {
      let res;
      if (entries.length > 1) {
        const content = h('div');
        const close = openSheet('Déplacement', content, { small: true });
        res = await moveItems(ctx, entries, destRel, progressView(content, 'Déplacement', entries.length));
        close();
      } else {
        res = await moveItems(ctx, entries, destRel);
      }
      toast(resultText(entries, 'déplacé', 'déplacée', res) + (res.done ? ` Destination : ${folderPathLabel(destRel)}.` : ''), { duration: res.failed.length ? 8000 : 4000 });
      onDone();
    },
  });
}

/** Envoie un ou plusieurs éléments (vidéos et/ou dossiers) dans la corbeille de kDrive, après confirmation. */
export function startTrash(ctx, entries, { onDone = () => {} } = {}) {
  if (!entries.length) return;
  const n = entries.length;
  const folders = entries.filter((e) => e.item.isDir);
  const companions = entries.reduce((sum, e) => sum + (e.siblings && !e.item.isDir && e.item.kind === 'video' ? companionsOf(e.siblings, e.item).length : 0), 0);
  let question;
  if (n === 1 && folders.length === 1) {
    question = `Mettre le dossier « ${entries[0].item.name} » et tout son contenu dans la corbeille de kDrive ?\nVous pourrez le restaurer depuis la corbeille de kDrive (app ou site kDrive).`;
  } else {
    const onlyVideos = folders.length === 0;
    const onlyFolders = folders.length === n;
    const what = n === 1
      ? `« ${entries[0].item.name} »`
      : onlyVideos
        ? `ces ${n} vidéos`
        : onlyFolders
          ? `ces ${n} dossiers et tout leur contenu`
          : `ces ${n} éléments (dont ${plural(folders.length, 'dossier et son contenu', 'dossiers et leur contenu')})`;
    const extra = companions ? `\n${plural(companions, 'fichier associé (sous-titres, affiche) ira', 'fichiers associés (sous-titres, affiches) iront')} aussi à la corbeille.` : '';
    question = `Mettre dans la corbeille de kDrive ?\n${what} pourra être restauré${n > 1 ? 's' : ''} depuis la corbeille de kDrive (app ou site kDrive).${extra}`;
  }
  if (!confirm(question)) return;
  (async () => {
    let res;
    if (n > 1) {
      const content = h('div');
      const close = openSheet('Corbeille de kDrive', content, { small: true });
      res = await trashItems(ctx, entries, progressView(content, 'Envoi dans la corbeille', n));
      close();
    } else {
      res = await trashItems(ctx, entries);
    }
    toast(resultText(entries, 'mis', 'mise', res, ' dans la corbeille de kDrive'), {
      duration: res.failed.length ? 8000 : 5000, action: 'Corbeille', onAction: () => openTrash(ctx, { onDone }),
    });
    onDone();
  })();
}

/** Feuille d'actions (⋯) pour un dossier ou une vidéo. */
export function openItemActions(ctx, item, siblings, { onDone = () => {}, onMetaChange = () => {} } = {}) {
  if (document.querySelector('.sheet-backdrop')) return;
  const content = h('div', { class: 'action-sheet' });
  const close = openSheet(item.name, content, { small: true });
  const actionRow = (iconName, label, fn, { danger = false, immediate = false, online = false } = {}) => h('button', {
    class: 'row action-row' + (danger ? ' danger' : ''), type: 'button', 'data-online-only': online ? '' : null,
    onclick: () => { close(immediate); fn(); },
  }, h('span', { class: 'row-icon' }, icon(iconName)), h('span', { class: 'row-body' }, h('span', { class: 'row-title' }, label)));

  const rows = [];
  if (item.isDir) {
    if (fileOpsAvailable(ctx)) {
      rows.push(
        actionRow('edit', 'Renommer', () => openRenameSheet(ctx, item, siblings, { onDone }), { immediate: true, online: true }),
        actionRow('folder', 'Déplacer', () => startMove(ctx, [{ item, siblings }], { onDone }), { immediate: true, online: true }),
        actionRow('trash', 'Supprimer (Corbeille)', () => startTrash(ctx, [{ item, siblings }], { onDone }), { danger: true, immediate: true, online: true }),
      );
    } else {
      rows.push(h('p', { class: 'help' }, 'Connectez-vous à kDrive pour gérer ce dossier.'));
    }
  } else {
    const fav = isFavorite(ctx.settings, item);
    const id = fileId(ctx.settings, item.rel);
    const rec = ctx.dm.get(id);
    const offline = !!(rec && rec.status === 'done');
    const prog = getProgress(ctx.settings, item);
    const watched = !!(prog && prog.watched);

    rows.push(
      actionRow('star', fav ? 'Retirer des favoris' : 'Favori', async () => {
        await toggleFavorite(ctx.settings, item);
        toast(fav ? 'Retiré des favoris.' : 'Ajouté aux favoris.');
        onMetaChange();
      }),
      actionRow('tag', 'Étiquettes', () => openTagsSheet(ctx, [item], { onDone: onMetaChange }), { immediate: true }),
      offline
        ? actionRow('trash', 'Supprimer hors ligne', async () => {
          if (!confirm(`Supprimer la copie hors ligne de « ${item.name} » ?\nLe fichier reste sur votre kDrive.`)) return;
          await ctx.dm.remove(id);
          toast('Copie hors ligne supprimée.');
          onMetaChange();
        })
        : actionRow('download', 'Télécharger', async () => {
          if (rec && (rec.status === 'paused' || rec.status === 'error')) { ctx.dm.resume(id); return; }
          if (!(await enoughSpace(item.size || 0))) return;
          await ctx.dm.add(ctx.settings, item, { subs: findSubtitles(siblings || [], item) });
          toast('Téléchargement ajouté à la file.');
        }),
      actionRow('check', watched ? 'Marquer non vue' : 'Marquer comme vue', async () => {
        await setWatched(ctx.settings, item, !watched);
        onMetaChange();
      }),
    );
    if (fileOpsAvailable(ctx)) {
      rows.push(
        actionRow('edit', 'Renommer', () => openRenameSheet(ctx, item, siblings, { onDone }), { immediate: true, online: true }),
        actionRow('folder', 'Déplacer', () => startMove(ctx, [{ item, siblings }], { onDone }), { immediate: true, online: true }),
        actionRow('trash', 'Supprimer (Corbeille)', () => startTrash(ctx, [{ item, siblings }], { onDone }), { danger: true, immediate: true, online: true }),
      );
    }
  }
  content.append(h('div', { class: 'list' }, rows));
}

/** Ouvre la corbeille de kDrive (site kDrive ; l'app kDrive, si elle est installée, peut la reprendre). */
export function openKdriveTrash(ctx) {
  window.open(trashPage(ctx.settings), '_blank', 'noopener');
}

/**
 * Feuille « Corbeille » : les éléments supprimés vont dans la corbeille de kDrive (bouton pour
 * l'ouvrir) ; en dessous, l'ancienne corbeille de DAVidéo (3.0.0 et 3.0.1) tant qu'elle n'est pas vide.
 */
export async function openTrash(ctx, { onDone = () => {} } = {}) {
  if (document.querySelector('.sheet-backdrop')) return;
  const legacy = h('div', { class: 'trash-list' }, spinner());
  const content = h('div', {},
    h('p', { class: 'help' }, 'Les éléments supprimés depuis DAVidéo vont dans la corbeille de kDrive. Ils y restent au moins 30 jours (durée réglable dans kDrive) : on les y restaure, ou on la vide, depuis l’app ou le site kDrive.'),
    h('button', { class: 'btn wide', type: 'button', onclick: () => openKdriveTrash(ctx) }, icon('trash'), 'Ouvrir la corbeille de kDrive'),
    legacy);
  openSheet('Corbeille', content);
  let changed = false;
  const finish = () => { if (changed) { changed = false; onDone(); } };
  async function load() {
    legacy.replaceChildren(spinner());
    let items;
    try {
      items = await listLegacyTrash();
    } catch (err) {
      legacy.replaceChildren(errorLine('Ancienne corbeille de DAVidéo illisible : ' + err.message), h('button', { class: 'btn wide', type: 'button', onclick: load }, 'Réessayer'));
      return;
    }
    if (!legacy.isConnected) return;
    if (!items.length) {
      legacy.replaceChildren();
      await tidyLegacyTrash().catch(() => {});
      finish();
      return;
    }
    const total = items.reduce((sum, it) => sum + (it.size || 0), 0);
    const sendAll = h('button', { class: 'btn wide danger', type: 'button', onclick: async () => {
      if (!confirm(`Envoyer ${plural(items.length, 'élément', 'éléments')} dans la corbeille de kDrive ?\nChacun est d’abord remis à son emplacement d’origine, pour que « Restaurer » de kDrive l’y remette.`)) return;
      sendAll.disabled = true;
      const failures = [];
      let here = 0;
      for (const [i, it] of items.entries()) {
        sendAll.textContent = `Envoi dans la corbeille… ${i + 1} / ${items.length}`;
        try {
          if (await sendLegacyToTrash(it) === 'here') here += 1;
          changed = true;
          await forgetListing(ctx.settings, parentOf(it.rel)).catch(() => {});
        } catch (err) {
          failures.push({ it, err });
          if (err && (err.kind === 'auth' || err.kind === 'network')) break;
        }
      }
      const tidy = failures.length ? false : await tidyLegacyTrash().catch(() => false);
      let text = failures.length
        ? `${plural(items.length - failures.length, 'élément envoyé', 'éléments envoyés')} dans la corbeille de kDrive, ${plural(failures.length, 'échec', 'échecs')} — « ${failures[0].it.name} » : ${failures[0].err.message}`
        : 'Ancienne corbeille vidée : tout est dans la corbeille de kDrive.';
      if (here) {
        text += here > 1
          ? ` ${here} éléments n’ont pas pu être remis à leur emplacement d’origine (nom déjà pris ou dossier disparu) : ils ont été supprimés depuis le dossier caché ${LEGACY_TRASH_NAME}.`
          : ` 1 élément n’a pas pu être remis à son emplacement d’origine (nom déjà pris ou dossier disparu) : il a été supprimé depuis le dossier caché ${LEGACY_TRASH_NAME}.`;
      }
      if (tidy) text += ` Le dossier caché ${LEGACY_TRASH_NAME}, désormais vide, est aussi dans la corbeille de kDrive.`;
      toast(text, { duration: 9000 });
      await load();
    } }, 'Tout envoyer dans la corbeille de kDrive');
    legacy.replaceChildren(
      h('h3', { class: 'section-title' }, 'Ancienne corbeille de DAVidéo'),
      h('p', { class: 'help' }, `Éléments supprimés avec DAVidéo 3.0.0 et 3.0.1, rangés dans le dossier caché ${LEGACY_TRASH_NAME} de votre kDrive${total ? ' (' + fmtBytes(total) + ')' : ''}. « Restaurer » les remet à leur emplacement d’origine.`),
      h('div', { class: 'list' }, items.map((it) => {
        const restore = h('button', { class: 'chip-btn', type: 'button', onclick: async () => {
          restore.disabled = true;
          restore.textContent = 'Restauration…';
          try {
            await restoreLegacy(it);
            changed = true;
            await forgetListing(ctx.settings, parentOf(it.rel)).catch(() => {});
            toast(`« ${it.name} » restauré.`);
            await load();
          } catch (err) {
            restore.disabled = false;
            restore.textContent = 'Restaurer';
            toast('Restauration impossible : ' + err.message, { duration: 7000 });
          }
        } }, 'Restaurer');
        const send = h('button', { class: 'chip-btn danger', type: 'button', 'aria-label': `Envoyer « ${it.name} » dans la corbeille de kDrive`, title: 'Envoyer dans la corbeille de kDrive', onclick: async () => {
          if (!confirm(`Envoyer « ${it.name} » dans la corbeille de kDrive ?`)) return;
          send.disabled = true;
          try {
            const where = await sendLegacyToTrash(it);
            changed = true;
            await forgetListing(ctx.settings, parentOf(it.rel)).catch(() => {});
            toast(where === 'here'
              ? `« ${it.name} » est dans la corbeille de kDrive. Son emplacement d’origine n’était plus disponible (nom déjà pris ou dossier disparu) : il a été supprimé depuis le dossier caché ${LEGACY_TRASH_NAME}.`
              : `« ${it.name} » est dans la corbeille de kDrive.`, { duration: where === 'here' ? 8000 : 4000 });
            await load();
          } catch (err) {
            send.disabled = false;
            toast('Envoi dans la corbeille impossible : ' + err.message, { duration: 7000 });
            await load();
          }
        } }, icon('trash'));
        const sub = [it.isDir ? 'Dossier' : fmtBytes(it.size), it.deletedAt ? 'supprimé le ' + fmtDateTime(it.deletedAt) : '', it.path].filter(Boolean).join(' · ');
        return h('div', { class: 'row' },
          h('span', { class: 'row-icon' + (it.isDir ? ' folder' : '') }, icon(it.isDir ? 'folder' : self.DAV.kindOf(it.name, false) === 'subtitle' ? 'subtitles' : 'film')),
          h('span', { class: 'row-body' }, h('span', { class: 'row-title' }, it.name), h('span', { class: 'row-sub' }, sub)),
          restore, send);
      })),
      sendAll);
    finish();
  }
  load();
}
