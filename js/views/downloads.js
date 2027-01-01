/* DAVidéo — vue Téléchargements : dossiers des vidéos hors ligne (sans réseau), file d'attente, stockage. */

import { h, icon, fmtBytes, fmtSpeed, fmtEta, fmtDuration, navBar, emptyState, banner, plural } from '../ui.js';
import { downloadButton } from '../components.js';
import { thumbKey, storedThumb, requestThumb } from '../thumbnails.js';
import { durationFor } from '../durations.js';
import { sortItems } from '../library.js';

const { profileKey, displayDecode, segments, parentOf, nameOf, fileId } = self.DAV;

export function renderDownloads(ctx, rel = '') {
  const ac = new AbortController();
  const hint = rel ? null : installHint(ctx);
  const body = h('div');

  const viewButton = h('button', { class: 'icon-btn', type: 'button', onclick: () => {
    ctx.setPref('view', ctx.prefs.view === 'grid' ? 'list' : 'grid');
    syncViewButton();
    draw();
  } });
  const syncViewButton = () => {
    const grid = ctx.prefs.view === 'grid';
    viewButton.replaceChildren(icon(grid ? 'list' : 'grid'));
    viewButton.setAttribute('aria-label', grid ? 'Afficher en liste' : 'Afficher en vignettes');
    viewButton.title = grid ? 'Liste' : 'Vignettes';
  };
  syncViewButton();

  const parent = parentOf(rel);
  const back = rel ? { label: parent ? nameOf(parent) : 'Téléchargements', onClick: () => ctx.back('#/downloads' + (parent ? '/' + parent : '')) } : null;
  const nav = navBar({ title: rel ? nameOf(rel) : 'Téléchargements', back, actions: [viewButton] });

  ctx.view.replaceChildren(h('section', { class: 'page downloads' }, nav, breadcrumbs(rel), hint, body));

  let scheduled = false;
  const schedule = () => {
    if (scheduled) return;
    scheduled = true;
    requestAnimationFrame(() => {
      scheduled = false;
      draw();
    });
  };
  ctx.dm.addEventListener('change', schedule, { signal: ac.signal });
  ctx.dm.addEventListener('progress', (e) => updateRow(ctx, body, e.detail.id), { signal: ac.signal });

  function draw() {
    const all = ctx.dm.list();
    const order = (r) => (r.queueOrder != null ? r.queueOrder : r.createdAt);
    const pending = all.filter((r) => r.status !== 'done')
      .sort((a, b) => (b.status === 'downloading') - (a.status === 'downloading') || order(a) - order(b));
    const done = all.filter((r) => r.status === 'done');
    const { folders, videos } = listing(done, rel);
    const listClass = ctx.prefs.view === 'grid' ? 'list grid' : 'list';
    const parts = [];

    // Page principale : l'état du stockage et « Tout supprimer » d'abord, puis les téléchargements
    // eux-mêmes (en cours, dossiers, vidéos).
    if (!rel && all.length) {
      const slot = h('div', { class: 'section' });
      parts.push(slot);
      drawStorage(ctx, slot, done);
      parts.push(h('div', { class: 'section' }, h('button', {
        class: 'btn danger wide', type: 'button',
        onclick: async () => {
          if (confirm('Supprimer tous les téléchargements de cet appareil ?\nLes fichiers restent sur le serveur.')) await ctx.dm.removeAll();
        },
      }, icon('trash'), 'Tout supprimer')));
    }

    if (!rel && pending.length) {
      const pausable = pending.some((r) => r.status === 'queued' || r.status === 'downloading');
      const resumable = pending.some((r) => r.status === 'paused' || r.status === 'error');
      const waiting = pending.filter((r) => r.status !== 'downloading');
      parts.push(h('div', { class: 'section' },
        h('div', { class: 'section-head' },
          h('h2', { class: 'section-title' }, 'En cours'),
          pausable ? h('button', { class: 'chip-btn', type: 'button', onclick: () => ctx.dm.pauseAll() }, icon('pause'), 'Tout mettre en pause') : null,
          resumable ? h('button', { class: 'chip-btn', type: 'button', onclick: () => ctx.dm.resumeAll() }, icon('download'), 'Tout reprendre') : null),
        h('div', { class: 'list' }, pending.map((rec) => pendingRow(ctx, rec, waiting)))));
    }

    if (folders.length) {
      parts.push(h('div', { class: 'section' },
        h('h2', { class: 'section-title' }, plural(folders.length, 'dossier', 'dossiers')),
        h('div', { class: listClass + ' folders' }, folders.map((f) => folderRow(f.rel, f.name)))));
    }

    if (videos.length) {
      const sorted = sortItems(videos.map(videoItem), ctx.prefs.sort);
      const recOf = new Map(videos.map((r) => [r.id, r]));
      parts.push(h('div', { class: 'section' },
        h('h2', { class: 'section-title' }, plural(videos.length, 'vidéo', 'vidéos')),
        h('div', { class: listClass }, sorted.map((item) => videoRow(ctx, recOf.get(item.id))))));
    }

    if (!rel && !all.length) {
      parts.push(emptyState('download', 'Aucun téléchargement',
        'Touchez l’icône de téléchargement à côté d’une vidéo pour la regarder sans connexion.'));
    } else if (rel && !folders.length && !videos.length) {
      parts.push(emptyState('folder', 'Aucune vidéo hors ligne ici',
        'Les vidéos téléchargées de ce dossier apparaîtront ici.'));
    }

    if (!rel && !all.length) {
      const slot = h('div', { class: 'section' });
      parts.push(slot);
      drawStorage(ctx, slot, done);
    }

    body.replaceChildren(...parts);
  }

  draw();
  ctx.restoreScroll(); // retour depuis une vidéo ou un sous-dossier : même position qu'avant
  return () => ac.abort();
}

/** Dossier d’un enregistrement : champ « folder », sinon le parent de « rel », sinon l’URL conservée. */
export function folderOf(rec) {
  if (rec && rec.folder != null && rec.folder !== '') {
    return rec.folder.endsWith('/') ? rec.folder : rec.folder + '/';
  }
  if (rec && rec.rel) return parentOf(rec.rel);
  const src = rec && (rec.href || rec.url || rec.src || rec.path) || '';
  if (!src) return '';
  try {
    const raw = /:\/\//.test(src) ? new URL(src).pathname : src;
    const path = decodeURIComponent(raw).replace(/^\/+/, '');
    const rel = path.split('/').filter(Boolean).map(encodeURIComponent).join('/');
    return parentOf(rel);
  } catch (_) {
    return '';
  }
}

function listing(done, prefix) {
  const folders = new Map();
  const videos = [];
  for (const rec of done) {
    const folder = folderOf(rec);
    if (prefix && folder !== prefix && !folder.startsWith(prefix)) continue;
    if (folder === prefix) {
      videos.push(rec);
      continue;
    }
    const rest = prefix ? folder.slice(prefix.length) : folder;
    const first = rest.split('/').filter(Boolean)[0];
    if (!first) continue;
    const rel = prefix + first + '/';
    if (!folders.has(rel)) folders.set(rel, displayDecode(first));
  }
  return {
    folders: [...folders.entries()].map(([rel, name]) => ({ rel, name }))
      .sort((a, b) => a.name.localeCompare(b.name, 'fr', { sensitivity: 'base' })),
    videos,
  };
}

function videoItem(rec) {
  return { id: rec.id, name: rec.name, isDir: false, size: rec.size || 0, mtime: rec.mtime || rec.completedAt || 0 };
}

function folderRow(rel, name) {
  return h('a', { class: 'row', href: '#/downloads/' + rel, 'data-folder-rel': rel },
    h('span', { class: 'row-icon folder' }, icon('folder')),
    h('span', { class: 'row-body' }, h('span', { class: 'row-title' }, name)),
    icon('chevron', 'row-chevron'));
}

function breadcrumbs(rel) {
  const segs = segments(rel);
  if (segs.length < 2) return null;
  const parts = [h('a', { href: '#/downloads' }, 'Téléchargements')];
  let acc = '';
  for (const seg of segs.slice(0, -1)) {
    acc += seg + '/';
    parts.push(h('span', { class: 'sep', 'aria-hidden': 'true' }, '›'), h('a', { href: '#/downloads/' + acc }, displayDecode(seg)));
  }
  return h('nav', { class: 'crumbs', 'aria-label': 'Emplacement' }, parts);
}

/**
 * Vignette d'une vidéo téléchargée : celle gardée sur l'appareil, sinon tirée de la vidéo (copie hors
 * ligne ou kDrive), sinon l'affiche mise en cache (rec.thumbUrl, servie par le service worker).
 */
function attachThumb(ctx, thumb, rec) {
  const item = { rel: rec.rel, name: rec.name, size: rec.size, mtime: rec.mtime, isDir: false, kind: 'video', fileid: rec.fileid || undefined };
  const job = { key: thumbKey(rec.id, rec), item, source: item };
  storedThumb(job.key).then(async (url) => {
    if (!url && ctx.prefs.thumbs) url = await requestThumb(job, { skipStored: true }).catch(() => null);
    url = url || rec.thumbUrl || null;
    if (!url || thumb.querySelector('img')) return;
    thumb.insertBefore(h('img', { src: url, alt: '', decoding: 'async', onerror: (e) => e.currentTarget.remove() }), thumb.querySelector('.dur'));
  });
}

function videoRow(ctx, rec) {
  const href = rec.profile === profileKey(ctx.settings) ? '#/play/' + rec.rel : '#/offline/' + encodeURIComponent(rec.id);
  const item = { rel: rec.rel, name: rec.name, size: rec.size, mtime: rec.mtime, fileid: rec.fileid || undefined };
  const d = durationFor(ctx.settings, item);
  const thumb = h('span', { class: 'thumb' },
    icon('film'),
    h('span', { class: 'dur', 'aria-hidden': 'true' }, d ? fmtDuration(d) : ''));
  attachThumb(ctx, thumb, rec);
  const sub = h('span', { class: 'row-sub' }, rec.size ? fmtBytes(rec.size) : '');
  const sameProfile = rec.profile === profileKey(ctx.settings);
  const actions = sameProfile
    ? downloadButton(ctx, item)
    : h('button', {
      class: 'dl', type: 'button', 'data-state': 'done', 'aria-label': 'Supprimer',
      onclick: async (event) => {
        event.preventDefault();
        event.stopPropagation();
        if (confirm(`Supprimer « ${rec.name} » de cet appareil ?`)) await ctx.dm.remove(rec.id);
      },
    }, icon('check'));
  if (sameProfile) {
    // l'id du bouton suit le profil courant : il coïncide avec rec.id
  }
  return h('div', { class: 'row video', 'data-row-id': rec.id },
    h('a', { class: 'row-main', href },
      thumb,
      h('span', { class: 'row-body' }, h('span', { class: 'row-title' }, rec.name), sub)),
    actions);
}

function pendingRow(ctx, rec, waiting = []) {
  const thumb = h('span', { class: 'thumb' }, icon('film'));
  attachThumb(ctx, thumb, rec);
  const bar = h('i');
  const main = h('div', { class: 'row-main' },
    thumb,
    h('span', { class: 'row-body' },
      h('span', { class: 'row-title' }, rec.name),
      h('span', { class: 'row-sub', 'data-status': '' }, statusText(rec, ctx.dm.live.get(rec.id))),
      h('span', { class: 'meter thin' + (rec.status === 'error' ? ' bad' : '') }, bar)));
  bar.style.width = ratio(rec, ctx.dm.live.get(rec.id)) * 100 + '%';

  const buttons = h('div', { class: 'row-actions' });
  if (rec.status === 'downloading' || rec.status === 'queued') {
    buttons.append(h('button', { class: 'icon-btn', type: 'button', 'aria-label': 'Mettre en pause', onclick: () => ctx.dm.pause(rec.id) }, icon('pause')));
  } else if (rec.status === 'paused' || rec.status === 'error') {
    buttons.append(h('button', { class: 'icon-btn', type: 'button', 'aria-label': 'Reprendre', onclick: () => ctx.dm.resume(rec.id) }, icon('download')));
  }
  const place = waiting.indexOf(rec);
  if (place > 0) {
    buttons.append(h('button', { class: 'icon-btn queue-btn', type: 'button', 'aria-label': 'Avancer dans la file', title: 'Avancer dans la file', onclick: () => ctx.dm.moveUp(rec.id) }, '↑'));
    if (place > 1) buttons.append(h('button', { class: 'icon-btn queue-btn', type: 'button', 'aria-label': 'Placer en tête de file', title: 'Placer en tête de file', onclick: () => ctx.dm.moveToTop(rec.id) }, '1ʳᵉ'));
  }
  buttons.append(h('button', {
    class: 'icon-btn danger', type: 'button', 'aria-label': 'Annuler le téléchargement', title: 'Annuler',
    onclick: async () => {
      if (confirm(`Annuler le téléchargement de « ${rec.name} » ?`)) await ctx.dm.remove(rec.id);
    },
  }, icon('close')));
  return h('div', { class: 'row video', 'data-row-id': rec.id }, main, buttons);
}

function ratio(rec, live) {
  if (rec.status === 'done') return 1;
  const bytes = live ? live.bytes : rec.bytes;
  return rec.size ? Math.min(1, bytes / rec.size) : 0;
}

function statusText(rec, live) {
  const bytes = live ? live.bytes : rec.bytes;
  const pct = Math.floor(ratio(rec, live) * 100);
  const amount = rec.size ? `${fmtBytes(bytes)} sur ${fmtBytes(rec.size)}` : fmtBytes(bytes);
  switch (rec.status) {
    case 'downloading': {
      const parts = [`${pct} %`, amount];
      if (live && live.speed > 0) {
        parts.push(fmtSpeed(live.speed));
        if (rec.size) parts.push('reste ' + fmtEta((rec.size - bytes) / live.speed));
      }
      return parts.join(' · ');
    }
    case 'queued':
      return rec.error ? `Nouvelle tentative bientôt (${rec.error})` : `En attente · ${amount}`;
    case 'paused':
      return `En pause · ${pct} % · ${amount}`;
    case 'error':
      return 'Erreur : ' + (rec.error || 'inconnue');
    default:
      return rec.size ? fmtBytes(rec.size) : '';
  }
}

function updateRow(ctx, body, id) {
  const el = body.querySelector(`[data-row-id="${CSS.escape(id)}"]`);
  const rec = ctx.dm.get(id);
  if (!el || !rec) return;
  const live = ctx.dm.live.get(id);
  const status = el.querySelector('[data-status]');
  if (status) status.textContent = statusText(rec, live);
  const bar = el.querySelector('.meter i');
  if (bar) bar.style.width = ratio(rec, live) * 100 + '%';
}

// Dernière mesure du stockage : la carte (en haut de page) est dessinée tout de suite avec elle, puis
// mise à jour, pour que la page ne saute pas à chaque changement d'un téléchargement.
let storageInfo = { estimate: null, persisted: null };

function drawStorage(ctx, el, done) {
  const total = done.reduce((sum, r) => sum + (r.size || 0), 0);
  const render = ({ estimate, persisted }) => {
    const lines = [h('div', { class: 'storage-head' },
      h('strong', null, done.length ? plural(done.length, 'vidéo hors ligne', 'vidéos hors ligne') : 'Aucune vidéo hors ligne'),
      h('span', null, fmtBytes(total)))];
    if (estimate && estimate.quota) {
      // iOS ne compte pas toujours les vidéos enregistrées dans son estimation (3,9 Mo affichés pour
      // 893 Mo de vidéos) : l'app occupe au moins leur total.
      const used = Math.max(estimate.usage || 0, total);
      const fill = h('i');
      fill.style.width = Math.min(100, (used / estimate.quota) * 100).toFixed(1) + '%';
      lines.push(h('span', { class: 'meter' }, fill),
        h('p', { class: 'storage-sub' }, `Utilisé par l’app : ${fmtBytes(used)} · encore ~${fmtBytes(Math.max(0, estimate.quota - used))} disponibles`));
    }
    if (persisted === true) lines.push(h('p', { class: 'storage-sub ok' }, 'Stockage persistant accordé : iOS ne supprimera pas ces vidéos de lui-même.'));
    else if (persisted === false && done.length) lines.push(h('p', { class: 'storage-sub' }, 'Stockage non garanti : iOS peut effacer ces données si l’appareil manque d’espace.'));
    el.replaceChildren(h('div', { class: 'list card' }, lines));
  };
  render(storageInfo);
  (async () => {
    let estimate = null;
    let persisted = null;
    try { if (navigator.storage && navigator.storage.estimate) estimate = await navigator.storage.estimate(); } catch (_) { /* indisponible */ }
    try { if (navigator.storage && navigator.storage.persisted) persisted = await navigator.storage.persisted(); } catch (_) { /* indisponible */ }
    storageInfo = { estimate, persisted };
    if (el.isConnected) render(storageInfo);
  })();
}

function installHint(ctx) {
  if (!ctx.env.ios || ctx.env.standalone) return null;
  return h('div', { class: 'section' }, banner('info', 'share', [
    h('strong', null, 'Installez DAVidéo sur l’écran d’accueil. '),
    'Dans Safari, touchez Partager puis « Sur l’écran d’accueil ». Ici, dans Safari, iOS efface les vidéos hors ligne après 7 jours d’utilisation de Safari sans ouvrir DAVidéo. L’app installée a son propre stockage, séparé de Safari et non soumis à cette limite : faites vos téléchargements depuis l’app installée.',
  ]));
}
