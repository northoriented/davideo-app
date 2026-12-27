/*
 * DAVidéo — « Nouveau dossier » dans la bibliothèque (kDrive, WebDAV MKCOL, qui refuse un nom déjà
 * pris), et menu « + » de la barre de navigation (Envoyer des fichiers / Nouveau dossier / Renommer
 * ce dossier / Corbeille).
 */

import { h, icon, toast, norm } from './ui.js';
import { createFolder } from './drive.js';
import { fetchListing } from './library.js';
import { openTrash, openRenameSheet } from './file-ops.js';
import { openUpload } from './upload.js';

const { nameOf } = self.DAV;
const folderLabel = (rel) => (rel ? nameOf(rel) : 'Bibliothèque');
/** Caractères refusés dans un nom (pour rester lisible sous Windows, macOS et iOS). */
export const BAD_NAME_CHARS = /[\\/:*?"<>|]/;

/** Erreur de saisie du nom, ou '' si le nom convient. */
export function nameProblem(name, existing) {
  const n = name.trim();
  if (!n) return 'Saisissez un nom de dossier.';
  if (n === '.' || n === '..') return 'Ce nom n’est pas autorisé.';
  if (BAD_NAME_CHARS.test(n)) return 'Le nom ne peut pas contenir les caractères / \\ : * ? " < > |';
  if (n.length > 200) return 'Nom trop long (200 caractères au plus).';
  const key = norm(n.normalize('NFC'));
  if ((existing || []).some((i) => norm(String(i.name).normalize('NFC')) === key)) return `Un élément nommé « ${n} » existe déjà ici.`;
  return '';
}

/**
 * Feuille « Nouveau dossier » dans rel. getItems() : éléments actuellement listés (contrôle des
 * doublons). onCreated(newRel, name) est appelé après la création.
 */
export function openNewFolder(ctx, rel, { getItems = () => [], onCreated = () => {} } = {}) {
  if (document.querySelector('.sheet-backdrop')) return;
  const prevFocus = document.activeElement;
  const input = h('input', {
    type: 'text', name: 'folder-name', autocomplete: 'off', autocorrect: 'off', spellcheck: 'false',
    autocapitalize: 'sentences', enterkeyhint: 'done', placeholder: 'Nouveau dossier', maxlength: '200',
  });
  const status = h('div', { class: 'form-status', 'aria-live': 'polite' });
  const submit = h('button', { class: 'btn primary wide', type: 'submit', disabled: true }, 'Créer');
  input.addEventListener('input', () => { submit.disabled = !input.value.trim(); status.replaceChildren(); });
  const form = h('form', { class: 'sheet-form', novalidate: true },
    h('div', { class: 'list form' }, h('label', { class: 'field' }, h('span', { class: 'field-label' }, 'Nom du dossier'), input)),
    status, submit);
  const close = () => {
    document.removeEventListener('keydown', onKey);
    backdrop.classList.add('out');
    setTimeout(() => backdrop.remove(), 200);
    if (prevFocus && prevFocus.focus) prevFocus.focus();
  };
  const sheet = h('div', { class: 'sheet sheet-small', role: 'dialog', 'aria-modal': 'true', 'aria-labelledby': 'sheet-title' },
    h('div', { class: 'sheet-head' },
      h('h2', { class: 'sheet-title', id: 'sheet-title' }, 'Nouveau dossier'),
      h('button', { class: 'icon-btn', type: 'button', 'aria-label': 'Fermer', onclick: close }, icon('close'))),
    h('p', { class: 'sheet-dest' }, icon('folder'), h('span', null, 'Dans « ', h('strong', null, folderLabel(rel)), ' »')),
    form);
  const backdrop = h('div', { class: 'sheet-backdrop', onclick: (e) => { if (e.target === backdrop) close(); } }, sheet);
  const onKey = (e) => { if (e.key === 'Escape') close(); };
  document.addEventListener('keydown', onKey);
  document.body.append(backdrop);
  requestAnimationFrame(() => input.focus());

  form.addEventListener('submit', async (e) => {
    e.preventDefault();
    const name = input.value.trim().normalize('NFC');
    const problem = nameProblem(name, getItems());
    if (problem) { status.replaceChildren(errorLine(problem)); return; }
    submit.disabled = true;
    submit.textContent = 'Création…';
    try {
      const { rel: newRel } = await createFolder(rel, name);
      await fetchListing(ctx.settings, rel).catch(() => {}); // cache à jour tout de suite
      close();
      onCreated(newRel, name);
      toast(`Dossier « ${name} » créé.`, { action: 'Ouvrir', onAction: () => { location.hash = '#/browse/' + newRel; } });
    } catch (err) {
      const message = err && err.kind === 'exists' ? `Un élément nommé « ${name} » existe déjà ici.` : (err && err.message) || String(err);
      status.replaceChildren(errorLine(message));
      submit.disabled = false;
      submit.textContent = 'Créer';
    }
  });
}

/** Bouton « + » : petit menu « Envoyer des fichiers » / « Nouveau dossier » / « Renommer ce dossier » / « Corbeille ». */
export function addMenuButton(ctx, rel, opts) {
  const btn = h('button', {
    class: 'icon-btn add-url', type: 'button', 'aria-haspopup': 'menu',
    'aria-label': 'Ajouter et outils', title: 'Ajouter et outils',
    onclick: () => openMenu(),
  }, icon('plus'));

  function openMenu() {
    if (document.querySelector('.menu-backdrop')) return;
    const r = btn.getBoundingClientRect();
    const item = (iconName, label, fn) => h('button', { class: 'menu-item', type: 'button', role: 'menuitem', onclick: () => { close(); fn(); } },
      h('span', { class: 'menu-label' }, label), icon(iconName));
    const menu = h('div', { class: 'menu', role: 'menu', 'aria-label': 'Ajouter' }, ...[
      item('upload', 'Envoyer des fichiers', () => openUpload(ctx, rel, { getItems: opts.getItems, onUploaded: opts.onCreated })),
      item('folder-plus', 'Nouveau dossier', () => openNewFolder(ctx, rel, opts)),
      rel && opts.getFolder ? item('sort', 'Renommer ce dossier', async () => openRenameSheet(ctx, await opts.getFolder(), null, { onDone: opts.onFolderRenamed || opts.onCreated })) : null,
      item('trash', 'Corbeille', () => openTrash(ctx, { onDone: opts.onCreated }))].filter(Boolean));
    menu.style.top = Math.round(r.bottom + 6) + 'px';
    menu.style.right = Math.max(8, Math.round(window.innerWidth - r.right)) + 'px';
    const backdrop = h('div', { class: 'menu-backdrop', onclick: (e) => { if (e.target === backdrop) close(); } }, menu);
    const onKey = (e) => { if (e.key === 'Escape') close(); };
    function close() {
      document.removeEventListener('keydown', onKey);
      backdrop.remove();
      btn.setAttribute('aria-expanded', 'false');
    }
    document.addEventListener('keydown', onKey);
    document.body.append(backdrop);
    // Menu plus large que la place à gauche du bouton (iPhone) : collé au bord gauche de l'écran.
    if (menu.getBoundingClientRect().left < 8) {
      menu.style.right = 'auto';
      menu.style.left = '8px';
      menu.style.maxWidth = 'calc(100vw - 16px)';
    }
    btn.setAttribute('aria-expanded', 'true');
    requestAnimationFrame(() => { const first = menu.querySelector('.menu-item'); if (first) first.focus(); });
  }
  return btn;
}

const errorLine = (text) => h('p', { class: 'error-line', role: 'alert' }, icon('alert'), text);
