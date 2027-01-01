/* DAVidéo — petits utilitaires d'interface (DOM, icônes, formats, notifications). */

/** Crée un élément : h('a', { href, class, onclick }, enfant1, enfant2…). Le texte est toujours échappé. */
export function h(tag, props, ...children) {
  const el = document.createElement(tag);
  if (props) {
    for (const [key, value] of Object.entries(props)) {
      if (value == null || value === false) continue;
      if (key === 'class') el.className = value;
      else if (key === 'dataset') Object.assign(el.dataset, value);
      else if (key.startsWith('on') && typeof value === 'function') el.addEventListener(key.slice(2), value);
      else if (typeof value === 'boolean') el.setAttribute(key, '');
      else el.setAttribute(key, String(value));
    }
  }
  for (const child of children.flat(Infinity)) {
    if (child == null || child === false) continue;
    el.append(child instanceof Node ? child : String(child));
  }
  return el;
}

const ICONS = {
  back: '<path d="M15 5l-7 7 7 7"/>',
  chevron: '<path d="M9 6l6 6-6 6"/>',
  folder: '<path d="M3 7.5A2.5 2.5 0 0 1 5.5 5H9l2 2.5h7.5A2.5 2.5 0 0 1 21 10v7.5a2.5 2.5 0 0 1-2.5 2.5h-13A2.5 2.5 0 0 1 3 17.5z"/>',
  film: '<rect x="3" y="4" width="18" height="16" rx="2.5"/><path d="M7.5 4v16M16.5 4v16M3 8.5h4.5M3 15.5h4.5M16.5 8.5H21M16.5 15.5H21"/>',
  download: '<path d="M12 4.5v10.5M7.5 10.5l4.5 4.5 4.5-4.5M5 19.5h14"/>',
  upload: '<path d="M12 15V4.5M7.5 9l4.5-4.5L16.5 9M5 19.5h14"/>',
  check: '<path d="M5 12.5l4.5 4.5L19 7.5"/>',
  pause: '<path d="M9.5 7v10M14.5 7v10"/>',
  play: '<path d="M8 5.5v13l11-6.5z" fill="currentColor"/>',
  trash: '<path d="M4 7h16M10 11v6M14 11v6M6 7l1 12.5A1.5 1.5 0 0 0 8.5 21h7a1.5 1.5 0 0 0 1.5-1.5L18 7M9 7V4.5A1.5 1.5 0 0 1 10.5 3h3A1.5 1.5 0 0 1 15 4.5V7"/>',
  refresh: '<path d="M20 12a8 8 0 1 1-2.34-5.66M20 4v5h-5"/>',
  search: '<circle cx="11" cy="11" r="6.5"/><path d="M20 20l-4.2-4.2"/>',
  sort: '<path d="M7 4v16M3.5 16.5L7 20l3.5-3.5M17 20V4M13.5 7.5L17 4l3.5 3.5"/>',
  settings: '<path d="M4 7h9M17 7h3M4 17h3M11 17h9"/><circle cx="15" cy="7" r="2"/><circle cx="9" cy="17" r="2"/>',
  library: '<rect x="3" y="3.5" width="18" height="13" rx="2.5"/><path d="M10.2 7.4v5.2l4.3-2.6z" fill="currentColor"/><path d="M7 20.5h10"/>',
  info: '<circle cx="12" cy="12" r="9"/><path d="M12 11v5.5M12 7.6v.01"/>',
  alert: '<path d="M10.3 4.2a2 2 0 0 1 3.4 0l7.6 13A2 2 0 0 1 19.6 20H4.4a2 2 0 0 1-1.7-2.8z"/><path d="M12 9.5v4.5M12 17v.01"/>',
  next: '<path d="M6 5.5v13l9.5-6.5z" fill="currentColor"/><path d="M18.5 5.5v13"/>',
  prev: '<path d="M18 5.5v13L8.5 12z" fill="currentColor"/><path d="M5.5 5.5v13"/>',
  close: '<path d="M6 6l12 12M18 6L6 18"/>',
  plus: '<path d="M12 5v14M5 12h14"/>',
  'folder-plus': '<path d="M3 7.5A2.5 2.5 0 0 1 5.5 5H9l2 2.5h7.5A2.5 2.5 0 0 1 21 10v7.5a2.5 2.5 0 0 1-2.5 2.5h-13A2.5 2.5 0 0 1 3 17.5z"/><path d="M12 10.5v6M9 13.5h6"/>',
  link: '<path d="M10 14a4 4 0 0 0 5.66 0l3-3a4 4 0 0 0-5.66-5.66l-1 1"/><path d="M14 10a4 4 0 0 0-5.66 0l-3 3a4 4 0 0 0 5.66 5.66l1-1"/>',
  offline: '<path d="M3 3l18 18"/><path d="M8.7 8.8A5 5 0 0 0 6.5 18H17M11.6 6.1A5.5 5.5 0 0 1 17.6 10.5 3.6 3.6 0 0 1 20.3 16"/>',
  server: '<rect x="3.5" y="4" width="17" height="7" rx="1.8"/><rect x="3.5" y="13" width="17" height="7" rx="1.8"/><path d="M7 7.5h.01M7 16.5h.01"/>',
  clock: '<circle cx="12" cy="12" r="8.5"/><path d="M12 7.5V12l3 2"/>',
  device: '<rect x="6.5" y="2.5" width="11" height="19" rx="2.5"/><path d="M10.5 18.5h3"/>',
  share: '<path d="M12 3.5v11M8 7.5l4-4 4 4"/><path d="M8.5 10.5H7A1.5 1.5 0 0 0 5.5 12v7A1.5 1.5 0 0 0 7 20.5h10a1.5 1.5 0 0 0 1.5-1.5v-7a1.5 1.5 0 0 0-1.5-1.5h-1.5"/>',
  grid: '<rect x="3.5" y="3.5" width="7" height="7" rx="1.6"/><rect x="13.5" y="3.5" width="7" height="7" rx="1.6"/><rect x="3.5" y="13.5" width="7" height="7" rx="1.6"/><rect x="13.5" y="13.5" width="7" height="7" rx="1.6"/>',
  list: '<path d="M8.5 6.5h12M8.5 12h12M8.5 17.5h12"/><path d="M4 6.5h.01M4 12h.01M4 17.5h.01" stroke-width="2.6"/>',
  subtitles: '<rect x="3" y="5" width="18" height="14" rx="2.5"/><path d="M7 15h4M13 15h4M7 11.5h2M11 11.5h6"/>',
  pip: '<rect x="3" y="5" width="18" height="14" rx="2.5"/><rect x="12" y="11" width="7" height="5.5" rx="1.2" fill="currentColor" stroke="none"/>',
  more: '<circle cx="5" cy="12" r="1.6" fill="currentColor" stroke="none"/><circle cx="12" cy="12" r="1.6" fill="currentColor" stroke="none"/><circle cx="19" cy="12" r="1.6" fill="currentColor" stroke="none"/>',
  edit: '<path d="M16.5 3.5a2.1 2.1 0 0 1 3 3L8 18l-4 1 1-4z"/>',
  tag: '<path d="M3.5 11.6V5A1.5 1.5 0 0 1 5 3.5h6.6a1.5 1.5 0 0 1 1.06.44l7.4 7.4a1.5 1.5 0 0 1 0 2.12l-6.6 6.6a1.5 1.5 0 0 1-2.12 0l-7.4-7.4a1.5 1.5 0 0 1-.44-1.06z"/><circle cx="8.2" cy="8.2" r="1.3"/>',
  star: '<path d="M12 3.5l2.7 5.5 6 .9-4.3 4.2 1 6-5.4-2.8-5.4 2.8 1-6-4.3-4.2 6-.9z"/>',
  shuffle: '<path d="M3.5 7.5h3c2.6 0 3.9 1.2 5.5 4.5s2.9 4.5 5.5 4.5h3"/><path d="M17.5 13.5l3 3-3 3"/><path d="M3.5 16.5h3c1.3 0 2.3-.3 3.1-1M14.4 8.5c.8-.7 1.8-1 3.1-1h3"/><path d="M17.5 4.5l3 3-3 3"/>',
  // 2.3.3 : presse-papiers avec une flèche « coller »
  paste: '<path d="M9 4.5H7A1.5 1.5 0 0 0 5.5 6v13.5A1.5 1.5 0 0 0 7 21h10a1.5 1.5 0 0 0 1.5-1.5V6A1.5 1.5 0 0 0 17 4.5h-2"/><rect x="9" y="2.5" width="6" height="3.5" rx="1.2"/><path d="M12 9.5v6.5M9.3 13.3l2.7 2.7 2.7-2.7"/>',
};

/** Icône SVG (tracés statiques, aucune donnée externe). */
export function icon(name, cls) {
  const tpl = document.createElement('template');
  tpl.innerHTML = '<svg class="icon' + (cls ? ' ' + cls : '') + '" viewBox="0 0 24 24" fill="none" stroke="currentColor" ' +
    'stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">' + (ICONS[name] || '') + '</svg>';
  return tpl.content.firstChild;
}

/* ------------------------------------------------------------------- formats */

const nf1 = new Intl.NumberFormat('fr-FR', { maximumFractionDigits: 1 });
const dateFmt = new Intl.DateTimeFormat('fr-FR', { day: 'numeric', month: 'short', year: 'numeric' });
const dateTimeFmt = new Intl.DateTimeFormat('fr-FR', { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' });

/** Taille en unités décimales, comme les Réglages d'iOS (1 Go = 10⁹ octets). */
export function fmtBytes(n) {
  if (n == null || Number.isNaN(n)) return '';
  const units = ['o', 'Ko', 'Mo', 'Go', 'To'];
  let i = 0;
  let v = Math.max(0, n);
  while (v >= 1000 && i < units.length - 1) { v /= 1000; i++; }
  return (i === 0 ? String(Math.round(v)) : nf1.format(v)) + ' ' + units[i];
}

export const fmtSpeed = (bytesPerSecond) => fmtBytes(bytesPerSecond) + '/s';
export const fmtDate = (ms) => (ms ? dateFmt.format(ms) : '');
export const fmtDateTime = (ms) => (ms ? dateTimeFmt.format(ms) : '');

export function fmtDuration(seconds) {
  if (!Number.isFinite(seconds) || seconds < 0) return '';
  const s = Math.floor(seconds % 60);
  const m = Math.floor(seconds / 60) % 60;
  const hrs = Math.floor(seconds / 3600);
  const pad = (x) => String(x).padStart(2, '0');
  return hrs ? `${hrs}:${pad(m)}:${pad(s)}` : `${m}:${pad(s)}`;
}

export function fmtEta(seconds) {
  if (!Number.isFinite(seconds) || seconds <= 0) return '';
  if (seconds < 60) return 'moins d’une minute';
  if (seconds < 3600) return Math.round(seconds / 60) + ' min';
  return Math.floor(seconds / 3600) + ' h ' + String(Math.round((seconds % 3600) / 60)).padStart(2, '0');
}

export const plural = (n, one, many) => n + ' ' + (n > 1 ? many : one);

/** Normalise pour la recherche (casse et accents ignorés). */
export function norm(s) {
  return String(s).normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase();
}

/* ----------------------------------------------------------------- composants */

/**
 * Barre de navigation (retour, actions) suivie d'un grand titre. Comme sur iOS, le titre
 * apparaît en petit dans la barre lorsque le grand titre sort de l'écran.
 * Renvoie un tableau d'éléments (accepté tel quel par h()).
 */
/** En-tête. Dans « actions », un tableau de boutons forme un groupe (une pilule de verre), un bouton
 * seul un rond de verre. */
export function navBar({ title, back, actions = [] }) {
  const bar = h('header', { class: 'nav' },
    h('div', { class: 'nav-start' }, back
      ? h('button', { class: 'nav-back', type: 'button', onclick: back.onClick, 'aria-label': 'Retour : ' + back.label },
        icon('back'), h('span', { class: 'nav-back-label' }, back.label))
      : null),
    h('div', { class: 'nav-title', 'aria-hidden': 'true' }, title || ''),
    h('div', { class: 'nav-actions' }, actions.map((a) => (Array.isArray(a) ? h('div', { class: 'nav-group' }, a) : a))));
  if (!title) return [bar];
  const large = h('h1', { class: 'page-title' }, title);
  if ('IntersectionObserver' in window) {
    requestAnimationFrame(() => {
      if (!large.isConnected) return;
      const offset = Math.round(bar.getBoundingClientRect().height);
      const observer = new IntersectionObserver(([entry]) => {
        if (!large.isConnected) { observer.disconnect(); return; }
        bar.classList.toggle('condensed', !entry.isIntersecting);
        bar.classList.toggle('scrolled', entry.intersectionRatio < 0.99);
      }, { rootMargin: `-${offset}px 0px 0px 0px`, threshold: [0, 0.99, 1] });
      observer.observe(large);
    });
  }
  return [bar, large];
}

/** Liste qui défile (dans une feuille) : fondu en bas tant qu'il reste du contenu plus bas, au lieu
 * d'une ligne coupée net par le bord (attribut data-more, voir app.css). */
export function fadeWhenMore(el) {
  const update = () => el.toggleAttribute('data-more', el.scrollHeight - el.clientHeight - el.scrollTop > 4);
  el.addEventListener('scroll', update, { passive: true });
  if ('ResizeObserver' in window) new ResizeObserver(update).observe(el);
  new MutationObserver(update).observe(el, { childList: true, subtree: true });
  requestAnimationFrame(update);
  return el;
}

/**
 * Petit menu sous un bouton ; Échap ou un toucher à côté le ferme. entries : objets
 * { icon, label, onSelect, checked } ou 'sep' (séparateur de groupe) ; les valeurs fausses sont
 * ignorées. « checked » (vrai ou faux) fait une option à cocher : la coche marque le choix en cours.
 */
export function openMenu(anchor, entries, { label = '' } = {}) {
  if (document.querySelector('.menu-backdrop')) return;
  const list = entries.filter(Boolean);
  const checkable = list.some((e) => e !== 'sep' && e.checked !== undefined);
  const menu = h('div', { class: 'menu', role: 'menu', 'aria-label': label }, list.map((e) => (e === 'sep'
    ? h('div', { class: 'menu-sep', role: 'separator' })
    : h('button', {
      class: 'menu-item', type: 'button',
      role: e.checked !== undefined ? 'menuitemradio' : 'menuitem',
      'aria-checked': e.checked !== undefined ? String(Boolean(e.checked)) : null,
      onclick: () => { close(); e.onSelect(); },
    },
    checkable ? h('span', { class: 'menu-check' }, e.checked ? icon('check') : null) : null,
    h('span', { class: 'menu-label' }, e.label),
    e.icon ? icon(e.icon) : null))));
  const r = anchor.getBoundingClientRect();
  menu.style.top = Math.round(r.bottom + 6) + 'px';
  menu.style.right = Math.max(8, Math.round(window.innerWidth - r.right)) + 'px';
  const backdrop = h('div', { class: 'menu-backdrop', onclick: (ev) => { if (ev.target === backdrop) close(); } }, menu);
  const onKey = (ev) => { if (ev.key === 'Escape') close(); };
  function close() {
    document.removeEventListener('keydown', onKey);
    backdrop.remove();
    anchor.setAttribute('aria-expanded', 'false');
  }
  document.addEventListener('keydown', onKey);
  document.body.append(backdrop);
  // Plus large que la place à gauche du bouton (iPhone) : collé au bord gauche de l'écran.
  if (menu.getBoundingClientRect().left < 8) {
    menu.style.right = 'auto';
    menu.style.left = '8px';
    menu.style.maxWidth = 'calc(100vw - 16px)';
  }
  anchor.setAttribute('aria-expanded', 'true');
  requestAnimationFrame(() => { const first = menu.querySelector('.menu-item'); if (first) first.focus(); });
  return close;
}

export const spinner = () => h('div', { class: 'spinner', role: 'progressbar', 'aria-label': 'Chargement' });

export function emptyState(iconName, title, text, actions) {
  return h('div', { class: 'empty' },
    icon(iconName),
    h('p', { class: 'empty-title' }, title),
    text ? h('p', { class: 'empty-text' }, text) : null,
    actions && actions.length ? h('div', { class: 'empty-actions' }, actions) : null);
}

export function banner(kind, iconName, content, actions) {
  return h('div', { class: 'banner ' + kind, role: kind === 'warn' ? 'alert' : 'status' },
    icon(iconName),
    h('div', { class: 'banner-text' }, content),
    actions || null);
}

/**
 * Bandeau de notification temporaire, avec action facultative. Renvoie la fonction de fermeture
 * (close.el : le bandeau). key : un seul bandeau par clé, le nouveau remplace l'ancien.
 */
export function toast(message, { action, onAction, duration = 4000, key = '' } = {}) {
  const host = document.getElementById('toasts');
  if (key) for (const old of host.querySelectorAll('.toast')) if (old.dataset.key === key) old.remove();
  const el = h('div', { class: 'toast', role: 'status', dataset: key ? { key } : null }, h('span', { class: 'toast-msg' }, message));
  let timer = 0;
  const close = () => {
    clearTimeout(timer);
    el.classList.add('out');
    setTimeout(() => el.remove(), 250);
  };
  if (action) {
    el.append(h('button', { type: 'button', onclick: () => { close(); if (onAction) onAction(); } }, action));
  }
  el.append(h('button', { type: 'button', class: 'toast-close', 'aria-label': 'Fermer', onclick: close }, icon('close')));
  host.append(el);
  if (duration) timer = setTimeout(close, duration);
  close.el = el;
  return close;
}
