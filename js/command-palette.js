/*
 * DAVidéo 2.2 — palette de commandes (⌘K / Ctrl+K) : retrouver une vidéo ou un dossier parmi ceux
 * déjà consultés, et lancer une action (onglets, apparence, réglages, vider le cache…).
 * ↑/↓ pour choisir, Entrée pour ouvrir, Échap pour fermer.
 */

import { h, icon, norm, toast } from './ui.js';
import { clearListingCache } from './library.js';
import { clearThumbs } from './thumbnails.js';


const { db, profileKey, parentOf, nameOf, displayDecode, segments } = self.DAV;

const MAX_RESULTS = 40;
let open = null; // fermeture de la palette ouverte

export const paletteOpen = () => !!open;

/** Dossiers et vidéos des listes enregistrées de la bibliothèque courante. */
export async function cachedEntries(settings) {
  const prefix = profileKey(settings) + '|';
  let rows = [];
  try { rows = await db.getAll('listings'); } catch (_) { rows = []; }
  const out = [];
  const seen = new Set();
  for (const entry of rows) {
    if (!entry || typeof entry.key !== 'string' || !entry.key.startsWith(prefix)) continue;
    for (const item of entry.items || []) {
      if (!(item.isDir || item.kind === 'video') || seen.has(item.rel)) continue;
      seen.add(item.rel);
      out.push(item);
    }
  }
  return out;
}

/** Chemin lisible du dossier parent (« Bibliothèque › Séries »). */
export function folderLabel(rel) {
  const parent = parentOf(rel);
  const parts = segments(parent).map(displayDecode);
  return ['Bibliothèque', ...parts].join(' › ');
}

export function openPalette(ctx) {
  if (open) return;
  if (document.querySelector('.sheet-backdrop')) return;
  const prevFocus = document.activeElement;
  const input = h('input', {
    type: 'search', class: 'palette-input', placeholder: 'Rechercher une vidéo, un dossier ou une action',
    autocomplete: 'off', autocorrect: 'off', autocapitalize: 'off', spellcheck: 'false', 'aria-label': 'Recherche rapide',
    role: 'combobox', 'aria-expanded': 'true', 'aria-controls': 'palette-list',
  });
  const list = h('div', { class: 'palette-list', id: 'palette-list', role: 'listbox' });
  const box = h('div', { class: 'palette', role: 'dialog', 'aria-modal': 'true', 'aria-label': 'Recherche rapide' },
    h('div', { class: 'palette-head' }, icon('search'), input,
      h('button', { class: 'icon-btn', type: 'button', 'aria-label': 'Fermer', onclick: () => close() }, icon('close'))),
    list);
  const backdrop = h('div', { class: 'palette-backdrop', onclick: (e) => { if (e.target === backdrop) close(); } }, box);
  let results = [];
  let index = 0;
  let entries = null;

  function close() {
    if (open !== close) return;
    open = null;
    document.removeEventListener('keydown', onKey, true);
    backdrop.remove();
    if (prevFocus && prevFocus.focus) prevFocus.focus();
  }
  open = close;

  const go = (hash) => { close(); if (location.hash !== hash) location.hash = hash; };
  const theme = self.DAVTheme;
  const actions = () => [
    { kind: 'action', label: 'Bibliothèque', icon: 'library', run: () => go('#/browse/') },
    { kind: 'action', label: 'Téléchargements', icon: 'download', run: () => go('#/downloads') },
    { kind: 'action', label: 'Réglages', icon: 'settings', run: () => go('#/settings') },
    { kind: 'action', label: theme && theme.scheme() === 'dark' ? 'Passer en mode Clair' : 'Passer en mode Nuit', icon: 'device', run: () => {
      if (!theme) return;
      theme.set(theme.scheme() === 'dark' ? 'light' : 'dark');
      close();
    } },
    { kind: 'action', label: 'Apparence automatique (système)', icon: 'device', run: () => { if (theme) theme.set('auto'); close(); } },
    { kind: 'action', label: 'Rechercher une mise à jour', icon: 'refresh', run: () => { close(); go('#/settings'); setTimeout(() => ctx.checkForUpdate(), 300); } },
    { kind: 'action', label: 'Vider le cache des dossiers et vignettes', icon: 'trash', run: async () => {
      close();
      await clearListingCache().catch(() => {});
      await clearThumbs().catch(() => {});
      await ctx.clearArtCache();
      toast('Listes de dossiers et vignettes effacées.');
    } },
  ];

  function compute() {
    const q = norm(input.value.trim());
    const words = q.split(/\s+/).filter(Boolean);
    const match = (text) => { const n = norm(text); return words.every((w) => n.includes(w)); };
    const acts = actions().filter((a) => !q || match(a.label)).map((a) => ({ ...a }));
    const found = [];
    if (q && entries) {
      for (const item of entries) {
        if (!match(item.name) && !match(folderLabel(item.rel))) continue;
        found.push({
          kind: item.isDir ? 'folder' : 'video', label: item.name, sub: folderLabel(item.rel), icon: item.isDir ? 'folder' : 'film',
          run: () => go(item.isDir ? '#/browse/' + item.rel : '#/play/' + item.rel),
        });
        if (found.length >= MAX_RESULTS) break;
      }
      found.sort((a, b) => (a.kind === b.kind ? 0 : a.kind === 'folder' ? -1 : 1));
    }
    results = q ? [...found, ...acts] : acts;
    index = 0;
    paint();
  }

  function paint() {
    if (!results.length) {
      list.replaceChildren(h('p', { class: 'palette-empty' }, 'Aucun résultat.'));
      return;
    }
    list.replaceChildren(...results.map((r, i) => h('button', {
      class: 'palette-item' + (i === index ? ' active' : ''), type: 'button', role: 'option', 'aria-selected': String(i === index),
      onmousemove: () => { if (index !== i) { index = i; paint(); } },
      onclick: () => r.run(),
    },
      h('span', { class: 'row-icon' + (r.kind === 'folder' ? ' folder' : '') }, icon(r.icon)),
      h('span', { class: 'row-body' }, h('span', { class: 'row-title' }, r.label), r.sub ? h('span', { class: 'row-sub' }, r.sub) : null),
      r.kind === 'action' ? h('span', { class: 'palette-kind' }, 'Action') : null)));
    const active = list.querySelector('.palette-item.active');
    if (active && active.scrollIntoView) active.scrollIntoView({ block: 'nearest' });
  }

  function onKey(e) {
    if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); close(); }
    else if (e.key === 'ArrowDown') { e.preventDefault(); if (results.length) { index = (index + 1) % results.length; paint(); } }
    else if (e.key === 'ArrowUp') { e.preventDefault(); if (results.length) { index = (index - 1 + results.length) % results.length; paint(); } }
    else if (e.key === 'Enter') { e.preventDefault(); if (results[index]) results[index].run(); }
    else if ((e.metaKey || e.ctrlKey) && (e.key === 'k' || e.key === 'K')) { e.preventDefault(); close(); }
  }
  document.addEventListener('keydown', onKey, true);
  input.addEventListener('input', compute);
  document.body.append(backdrop);
  compute();
  cachedEntries(ctx.settings).then((list2) => { entries = list2; if (open === close) compute(); });
  requestAnimationFrame(() => input.focus());
}

/** Raccourci global ⌘K / Ctrl+K, et bouton de la barre latérale. */
export function installPalette(ctx) {
  document.addEventListener('keydown', (e) => {
    if (!(e.metaKey || e.ctrlKey) || e.altKey || (e.key !== 'k' && e.key !== 'K')) return;
    e.preventDefault();
    if (open) return;
    openPalette(ctx);
  });
}
