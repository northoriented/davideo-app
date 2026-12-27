/* DAVidéo 2.2 — feuilles (panneaux) génériques : infos, étiquettes. */

import { h, icon, norm } from './ui.js';
import { loadMetadata, getMeta, getAllTags, setTags } from './metadata.js';

/** Ouvre une feuille avec un titre et un contenu. Renvoie une fonction de fermeture. */
export function openSheet(title, content, { small = false } = {}) {
  const prevFocus = document.activeElement;
  const closeButton = h('button', { class: 'icon-btn', type: 'button', 'aria-label': 'Fermer', onclick: () => close() }, icon('close'));
  const sheet = h('div', { class: 'sheet' + (small ? ' sheet-small' : ''), role: 'dialog', 'aria-modal': 'true', 'aria-label': title },
    h('div', { class: 'sheet-head' }, h('h2', { class: 'sheet-title' }, title), closeButton),
    content);
  const backdrop = h('div', { class: 'sheet-backdrop', onclick: (e) => { if (e.target === backdrop) close(); } }, sheet);
  const onKey = (e) => { if (e.key === 'Escape') close(); };
  // close.canClose : fonction facultative, consultée à chaque fermeture (sauf close('force')) ; si
  // elle renvoie false, la feuille reste ouverte (ex. « Arrêter l'envoi en cours ? » refusé).
  function close(immediate = false) {
    if (close.canClose && immediate !== 'force' && close.canClose() === false) return;
    document.removeEventListener('keydown', onKey);
    if (immediate === true || immediate === 'force') backdrop.remove();
    else {
      backdrop.classList.add('out');
      setTimeout(() => backdrop.remove(), 200);
    }
    if (prevFocus && prevFocus.focus) prevFocus.focus();
  }
  document.addEventListener('keydown', onKey);
  document.body.append(backdrop);
  close.sheet = sheet;
  return close;
}

/**
 * Étiquettes d'une ou plusieurs vidéos : cases pour les étiquettes existantes, champ pour en créer.
 * Pour plusieurs vidéos, une étiquette est ajoutée à toutes si elle manque à au moins une.
 */
export async function openTagsSheet(ctx, items, { onDone = () => {} } = {}) {
  if (document.querySelector('.sheet-backdrop')) return;
  await loadMetadata();
  const settings = ctx.settings;
  const all = getAllTags(settings);
  const names = new Map(all.map((t) => [norm(t.tag), t.tag]));
  for (const item of items) for (const t of getMeta(settings, item).tags) if (!names.has(norm(t))) names.set(norm(t), t);
  const chosen = new Set();
  for (const [k] of names) if (items.every((item) => getMeta(settings, item).tags.some((t) => norm(t) === k))) chosen.add(k);

  const list = h('div', { class: 'list tag-list' });
  const paint = () => {
    const rows = Array.from(names.entries()).sort((a, b) => a[1].localeCompare(b[1], 'fr', { sensitivity: 'base' }));
    list.replaceChildren(...(rows.length ? rows.map(([k, tag]) => {
      const box = h('input', { type: 'checkbox', class: 'tag-check' });
      box.checked = chosen.has(k);
      box.addEventListener('change', () => { if (box.checked) chosen.add(k); else chosen.delete(k); });
      return h('label', { class: 'row' }, h('span', { class: 'row-body' }, h('span', { class: 'row-title' }, tag)), box);
    }) : [h('p', { class: 'help tag-empty' }, 'Aucune étiquette pour l’instant. Créez-en une ci-dessous.')]));
  };
  paint();

  const input = h('input', { type: 'text', placeholder: 'Nouvelle étiquette', maxlength: '40', autocomplete: 'off', enterkeyhint: 'done' });
  const add = () => {
    const tag = input.value.trim().replace(/\s+/g, ' ').slice(0, 40);
    if (!tag) return;
    names.set(norm(tag), names.get(norm(tag)) || tag);
    chosen.add(norm(tag));
    input.value = '';
    paint();
  };
  const addButton = h('button', { class: 'btn', type: 'button', onclick: add }, 'Ajouter');
  input.addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); add(); } });

  const save = h('button', { class: 'btn primary wide', type: 'button', onclick: async () => {
    add();
    save.disabled = true;
    for (const item of items) {
      const keep = getMeta(settings, item).tags.filter((t) => chosen.has(norm(t)));
      const kept = new Set(keep.map(norm));
      const next = [...keep];
      for (const k of chosen) if (!kept.has(k)) next.push(names.get(k));
      // Étiquettes décochées : retirées. Pour une sélection multiple, seules les étiquettes connues sont concernées.
      await setTags(settings, item, next);
    }
    close();
    onDone();
  } }, 'Enregistrer');

  const close = openSheet(items.length > 1 ? 'Étiquettes (' + items.length + ' vidéos)' : 'Étiquettes', [
    items.length > 1 ? h('p', { class: 'sheet-dest' }, 'Une étiquette cochée est ajoutée à toutes les vidéos sélectionnées ; décochée, elle leur est retirée.') : null,
    list,
    h('div', { class: 'tag-new' }, input, addButton),
    save,
  ]);
}
