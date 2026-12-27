/* DAVidéo — composants partagés : bouton de téléchargement à anneau de progression. */

import { h, icon, fmtBytes, toast } from './ui.js';
import { artworkIndex, findArtwork } from './library.js';
import { findSubtitles } from './subtitles.js';
import { thumbKey, requestThumb } from './thumbnails.js';

const { fileId, profileKey } = self.DAV;
const CIRCUMFERENCE = 2 * Math.PI * 15;
const GLYPHS = { none: 'download', queued: 'clock', downloading: 'pause', paused: 'download', error: 'alert', done: 'check' };

/** Vignette d'une vidéo : celle de son affiche (« Film.jpg ») s'il y en a une, sinon une image tirée de la vidéo. */
export function thumbJob(ctx, item, art = null) {
  return { key: thumbKey(fileId(ctx.settings, item.rel), item), item, source: art || item };
}

/**
 * Bouton qui reflète l'état du téléchargement d'une vidéo et agit selon cet état
 * (télécharger, mettre en pause, reprendre, supprimer).
 * @param extras () => { subs, thumb } évalué au moment du clic (thumb : cf. thumbJob)
 */
export function downloadButton(ctx, item, { big = false, extras } = {}) {
  const id = fileId(ctx.settings, item.rel);
  const el = h('button', { class: big ? 'btn dl dl-big' : 'dl', type: 'button', 'data-dl-id': id });
  const ring = document.createElement('template');
  ring.innerHTML = '<svg class="ring" viewBox="0 0 36 36" aria-hidden="true">' +
    '<circle class="ring-track" cx="18" cy="18" r="15"/>' +
    `<circle class="ring-bar" cx="18" cy="18" r="15" stroke-dasharray="${CIRCUMFERENCE} ${CIRCUMFERENCE}" stroke-dashoffset="${CIRCUMFERENCE}"/>` +
    '</svg>';
  el.append(h('span', { class: 'dl-ring' }, ring.content.firstChild, h('span', { class: 'dl-glyph' })));
  if (big) el.append(h('span', { class: 'dl-label' }));
  el.addEventListener('click', (event) => {
    event.preventDefault();
    event.stopPropagation();
    onClick(ctx, id, item, extras).catch((err) => console.error(err));
  });
  renderDownloadState(el, ctx.dm.get(id), ctx.dm.live.get(id));
  return el;
}

async function onClick(ctx, id, item, extras) {
  const rec = ctx.dm.get(id);
  const state = rec ? rec.status : 'none';
  if (state === 'queued' || state === 'downloading') return ctx.dm.pause(id);
  if (state === 'paused' || state === 'error') return ctx.dm.resume(id);
  if (state === 'done') {
    if (confirm(`Supprimer « ${rec.name} » de cet appareil ?\nLe fichier reste sur votre kDrive.`)) await ctx.dm.remove(id);
    return;
  }
  if (!(await enoughSpace(item.size))) return;
  const more = extras ? extras() : {};
  await ctx.dm.add(ctx.settings, item, more);
  // La vignette est gardée sur l'appareil : elle s'affichera aussi hors ligne.
  requestThumb(more.thumb || thumbJob(ctx, item)).catch(() => {});
}

export async function enoughSpace(size) {
  if (!size || !navigator.storage || !navigator.storage.estimate) return true;
  try {
    const { usage = 0, quota = 0 } = await navigator.storage.estimate();
    if (quota && quota - usage < size * 1.05) {
      return confirm(`Espace disponible estimé : ${fmtBytes(quota - usage)}.\nCette vidéo fait ${fmtBytes(size)}. Télécharger quand même ?`);
    }
  } catch (_) { /* estimation indisponible */ }
  return true;
}

export function renderDownloadState(el, rec, live) {
  const state = rec ? rec.status : 'none';
  const size = (rec && rec.size) || 0;
  const bytes = live ? live.bytes : rec ? rec.bytes : 0;
  const ratio = state === 'done' ? 1 : size ? Math.min(1, bytes / size) : 0;
  const pct = Math.floor(ratio * 100);
  el.dataset.state = state;
  el.querySelector('.ring-bar').setAttribute('stroke-dashoffset', String(CIRCUMFERENCE * (1 - ratio)));
  const glyph = el.querySelector('.dl-glyph');
  if (glyph.dataset.icon !== GLYPHS[state]) {
    glyph.replaceChildren(icon(GLYPHS[state]));
    glyph.dataset.icon = GLYPHS[state];
  }
  const labels = {
    none: 'Télécharger',
    queued: bytes ? `En attente · ${pct} %` : 'En attente…',
    downloading: `${pct} % · Pause`,
    paused: `Reprendre · ${pct} %`,
    error: 'Réessayer',
    done: 'Disponible hors ligne',
  };
  const aria = {
    none: 'Télécharger pour regarder hors ligne',
    queued: 'En file d’attente, toucher pour mettre en pause',
    downloading: `Téléchargement ${pct} %, toucher pour mettre en pause`,
    paused: `En pause à ${pct} %, toucher pour reprendre`,
    error: 'Erreur de téléchargement, toucher pour réessayer',
    done: 'Téléchargé, toucher pour supprimer de l’appareil',
  };
  el.setAttribute('aria-label', aria[state]);
  const label = el.querySelector('.dl-label');
  if (label) label.textContent = labels[state];
}

export function refreshDownloadButtons(ctx, id) {
  const rec = ctx.dm.get(id);
  const live = ctx.dm.live.get(id);
  for (const el of document.querySelectorAll(`[data-dl-id="${CSS.escape(id)}"]`)) renderDownloadState(el, rec, live);
}


/** Le dossier (ou un sous-dossier) contient au moins une vidéo entièrement téléchargée. */
export function folderHasOffline(ctx, folderRel) {
  if (!folderRel) return false;
  const prefix = folderRel.endsWith('/') ? folderRel : folderRel + '/';
  const profile = profileKey(ctx.settings);
  for (const rec of ctx.dm.list()) {
    if (rec.status === 'done' && rec.profile === profile && rec.rel.startsWith(prefix)) return true;
  }
  return false;
}

/** Vidéos du dossier (enfants directs) qui ne sont ni terminées, ni déjà en file. */
export function pendingFolderVideos(ctx, videos) {
  return videos.filter((v) => {
    const rec = ctx.dm.get(fileId(ctx.settings, v.rel));
    return !rec || (rec.status !== 'done' && rec.status !== 'queued' && rec.status !== 'downloading');
  });
}

export function downloadAllButton(ctx, videos, items) {
  const el = h('button', { class: 'dl-all', type: 'button', 'data-dl-all': '' });
  el._videos = videos;
  el._items = items;
  syncDownloadAll(el, ctx, videos);
  el.addEventListener('click', (event) => {
    event.preventDefault();
    if (el.disabled) return;
    queueFolderVideos(ctx, el._videos, el._items).catch((err) => console.error(err));
  });
  return el;
}

export function syncDownloadAll(el, ctx, videos) {
  const pending = pendingFolderVideos(ctx, videos);
  const allDone = videos.length > 0 && videos.every((v) => {
    const rec = ctx.dm.get(fileId(ctx.settings, v.rel));
    return rec && rec.status === 'done';
  });
  el.disabled = !pending.length;
  el.dataset.state = allDone ? 'done' : pending.length ? 'ready' : 'queued';
  const label = allDone ? 'Toutes hors ligne'
    : pending.length && pending.length < videos.length ? 'Télécharger le reste'
    : 'Tout télécharger';
  el.replaceChildren(icon(allDone ? 'check' : pending.length ? 'download' : 'clock'), h('span', {}, label));
  el.setAttribute('aria-label', allDone
    ? 'Toutes les vidéos de ce dossier sont disponibles hors ligne'
    : pending.length
      ? (pending.length < videos.length
        ? `Télécharger les ${pending.length} vidéos restantes de ce dossier`
        : 'Télécharger toutes les vidéos de ce dossier')
      : 'Toutes les vidéos de ce dossier sont déjà en file d’attente');
}

/** Met à jour le pastille des dossiers et le bouton « Tout télécharger » sans redessiner la page. */
export function refreshFolderChrome(ctx) {
  for (const el of document.querySelectorAll('[data-folder-rel]')) {
    const badge = el.querySelector('.folder-offline');
    if (badge) badge.hidden = !folderHasOffline(ctx, el.dataset.folderRel);
  }
  const btn = document.querySelector('[data-dl-all]');
  if (btn && btn._videos) syncDownloadAll(btn, ctx, btn._videos);
}

async function queueFolderVideos(ctx, videos, items) {
  const pending = pendingFolderVideos(ctx, videos);
  if (!pending.length) {
    toast('Toutes les vidéos de ce dossier sont déjà disponibles hors ligne ou en file d’attente.');
    return;
  }
  const total = pending.reduce((sum, v) => sum + (v.size || 0), 0);
  const n = pending.length;
  const question = n === 1
    ? `Télécharger « ${pending[0].name} » (${fmtBytes(total)}) pour la regarder hors ligne ?`
    : `Télécharger ${n} vidéos (${fmtBytes(total)}) de ce dossier pour les regarder hors ligne ?`;
  if (!confirm(question)) return;
  if (!(await enoughSpace(total))) return;
  const art = artworkIndex(items);
  let added = 0;
  for (const item of pending) {
    const rec = ctx.dm.get(fileId(ctx.settings, item.rel));
    if (rec && (rec.status === 'paused' || rec.status === 'error')) {
      ctx.dm.resume(rec.id);
      added += 1;
      continue;
    }
    await ctx.dm.add(ctx.settings, item, { subs: findSubtitles(items, item) });
    requestThumb(thumbJob(ctx, item, findArtwork(art, item))).catch(() => {});
    added += 1;
  }
  toast(added === 1 ? '1 vidéo ajoutée à la file d’attente.' : `${added} vidéos ajoutées à la file d’attente.`);
}
