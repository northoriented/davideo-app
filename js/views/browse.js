/* DAVidéo — vue Bibliothèque : navigation dans les dossiers du kDrive. */

import { h, icon, fmtBytes, fmtDate, fmtDateTime, fmtDuration, norm, navBar, spinner, emptyState, banner, plural, toast, openMenu } from '../ui.js';
import { cachedListing, fetchListing, sortItems, artworkIndex, findArtwork } from '../library.js';
import { storedThumb, requestThumb, clearThumbQueue } from '../thumbnails.js';
import { findSubtitles } from '../subtitles.js';
import { downloadButton, downloadAllButton, folderHasOffline, thumbJob, syncDownloadAll } from '../components.js';
import { durationFor, onDuration } from '../durations.js';
import { addMenuButton, openNewFolder } from '../new-folder.js';
import { openUpload, uploadDropped, droppedFiles } from '../upload.js';
import { renameAvailable, renameButton } from '../rename.js';
import { startLogin } from '../drive.js';
import { loadMetadata, getMeta, isFavorite, toggleFavorite, getAllTags, onMetadata } from '../metadata.js';
import { loadProgress, getProgress, progressRatio, onProgress } from '../positions.js';
import { openTagsSheet } from '../sheets.js';
import { fileOpsAvailable, openRenameSheet, startMove, startTrash, openItemActions } from '../file-ops.js';
import { cachedListing as cachedListing2 } from '../library.js';
import { enoughSpace } from '../components.js';

const { parentOf, nameOf, segments, displayDecode, extOf, mimeFor, fileId, db, profileKey } = self.DAV;
const SKIP_STORED = { skipStored: true }; // storedThumb vient d'être appelé : pas de seconde lecture
const SEARCH_DELAY = 130; // ms après la dernière frappe avant de filtrer

export function renderBrowse(ctx, rel) {
  const ac = new AbortController();
  const parent = parentOf(rel);
  const appFolder = ctx.appRel(); // dossier contenant l'app elle-même (si elle est dans la bibliothèque)
  let items = null;
  let signature = '';
  let query = '';
  let painted = false;
  let filter = 'all'; // all | fav | offline | unwatched | tag:<nom>
  let scope = 'folder'; // folder | library
  let selecting = false;
  const selected = new Set(); // rel des vidéos cochées
  let libraryEntries = null; // dossiers et vidéos des listes enregistrées (recherche globale)
  let metaReady = false;

  // Vignettes : celles déjà sur l'appareil tout de suite, les autres fabriquées (une à la fois)
  // seulement quand la ligne devient visible.
  const thumbJobs = new WeakMap();
  const observed = new Set(); // lignes suivies par l'observateur (retirées dès qu'elles quittent la page)
  const observer = ctx.prefs.thumbs && 'IntersectionObserver' in window
    ? new IntersectionObserver((entries) => {
      for (const entry of entries) {
        if (!entry.isIntersecting) continue;
        observer.unobserve(entry.target);
        observed.delete(entry.target);
        const job = thumbJobs.get(entry.target);
        if (job) job();
      }
    }, { rootMargin: '300px 0px' })
    : null;
  // Durée en bas à droite des vignettes (grille) : connue tout de suite ou complétée plus tard.
  const durItems = new Map(); // élément .dur → item
  const durLabel = (item) => {
    const d = durationFor(ctx.settings, item);
    const el = h('span', { class: 'dur', 'aria-hidden': 'true' }, d ? fmtDuration(d) : '');
    if (!d) durItems.set(el, item);
    return el;
  };
  const fillDurations = () => {
    for (const [el, item] of durItems) {
      if (!el.isConnected) { durItems.delete(el); continue; }
      const d = durationFor(ctx.settings, item);
      if (d) { el.textContent = fmtDuration(d); durItems.delete(el); }
    }
  };
  const offDuration = onDuration(fillDurations);

  const autoThumb = ctx.prefs.thumbs ? (row, thumb, job) => {
    const show = (url) => {
      if (!url || ac.signal.aborted || thumb.querySelector('img')) return;
      thumb.insertBefore(h('img', { src: url, alt: '', decoding: 'async', onerror: (e) => e.currentTarget.remove() }), thumb.querySelector('.ext'));
    };
    storedThumb(job.key).then((url) => {
      if (url) return show(url);
      if (ac.signal.aborted) return;
      if (!observer) { requestThumb(job, SKIP_STORED).then(show); return; }
      thumbJobs.set(row, () => requestThumb({ ...job, el: row }, SKIP_STORED).then(show));
      observer.observe(row);
      observed.add(row);
    });
  } : null;

  const sortSelect = h('select', { 'aria-label': 'Trier par' },
    h('option', { value: 'name' }, 'Trier par nom'),
    h('option', { value: 'date' }, 'Trier par date'),
    h('option', { value: 'size' }, 'Trier par taille'));
  sortSelect.value = ctx.prefs.sort;
  sortSelect.addEventListener('change', () => { ctx.setPref('sort', sortSelect.value); draw(); });
  const sortButton = h('label', { class: 'icon-btn select-btn wide-only', title: 'Trier' }, icon('sort'), sortSelect);
  // Affichage : liste (d'origine) ou vignettes (grille de cartes), mémorisé dans les préférences.
  const viewButton = h('button', { class: 'icon-btn wide-only', type: 'button', onclick: () => {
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
  const selectButton = h('button', { class: 'icon-btn select-toggle', type: 'button', 'aria-label': 'Sélectionner', title: 'Sélectionner', onclick: () => setSelecting(!selecting) }, icon('check'));
  const refreshButton = h('button', { class: 'icon-btn wide-only', type: 'button', 'aria-label': 'Actualiser', title: 'Actualiser', onclick: () => load(true) }, icon('refresh'));
  const setView = (mode) => { if (ctx.prefs.view !== mode) viewButton.click(); };
  const setSort = (key) => { if (sortSelect.value !== key) { sortSelect.value = key; sortSelect.dispatchEvent(new Event('change')); } };
  const optionsButton = h('button', {
    class: 'icon-btn narrow-only', type: 'button', 'aria-haspopup': 'menu', 'aria-label': 'Affichage, tri et actualisation', title: 'Affichage',
    onclick: () => openMenu(optionsButton, [
      { label: 'Vignettes', icon: 'grid', checked: ctx.prefs.view === 'grid', onSelect: () => setView('grid') },
      { label: 'Liste', icon: 'list', checked: ctx.prefs.view !== 'grid', onSelect: () => setView('list') },
      'sep',
      { label: 'Trier par nom', checked: sortSelect.value === 'name', onSelect: () => setSort('name') },
      { label: 'Trier par date', checked: sortSelect.value === 'date', onSelect: () => setSort('date') },
      { label: 'Trier par taille', checked: sortSelect.value === 'size', onSelect: () => setSort('size') },
      'sep',
      { label: 'Actualiser', icon: 'refresh', onSelect: async () => { if (await load(true)) toast('Dossier actualisé.'); } },
    ], { label: 'Affichage' }),
  }, icon('more'));

  // Nouveau dossier : contrôle des doublons sur la liste affichée, puis actualisation.
  const folderOpts = {
    getItems: () => items || [],
    onCreated: () => { signature = ''; load(true); },
    // 2.3 : « Renommer ce dossier » (menu +), à partir de la liste du dossier parent
    getFolder: rel ? async () => {
      if (!parentItems) {
        const c = await cachedListing2(ctx.settings, parentOf(rel)).catch(() => null);
        parentItems = c ? c.items : null;
      }
      if (!parentItems) parentItems = await fetchListing(ctx.settings, parentOf(rel)).then((c) => c.items).catch(() => null);
      const hit = parentItems && parentItems.find((i) => i.isDir && i.rel === rel);
      return { rel, name: nameOf(rel), isDir: true, kind: 'folder', folderid: hit ? hit.folderid : undefined };
    } : null,
    onFolderRenamed: (toRel) => { if (toRel) location.hash = '#/browse/' + toRel; },
  };
  let parentItems = null;
  if (rel) cachedListing2(ctx.settings, parentOf(rel)).then((c) => { parentItems = c ? c.items : null; }).catch(() => {});
  // Après un renommage : liste relue tout de suite, puis encore une fois (par prudence).
  const renamed = () => {
    signature = '';
    load(true);
    setTimeout(() => { if (!ac.signal.aborted) load(true); }, 3000);
  };
  const back = rel ? { label: parent ? nameOf(parent) : 'Bibliothèque', onClick: () => ctx.back('#/browse/' + parent) } : null;
  const nav = navBar({ title: rel ? nameOf(rel) : 'Bibliothèque', back, actions: [addMenuButton(ctx, rel, folderOpts), [selectButton, viewButton, sortButton, refreshButton, optionsButton]] });

  const search = h('input', {
    type: 'search', placeholder: 'Rechercher dans ce dossier', enterkeyhint: 'search',
    autocomplete: 'off', autocorrect: 'off', autocapitalize: 'off', spellcheck: 'false',
  });
  let searchTimer = 0;
  const applySearch = () => {
    clearTimeout(searchTimer);
    searchTimer = 0;
    const next = norm(search.value.trim());
    if (next === query) return;
    query = next;
    syncScope();
    if (scope === 'library' && query) { draw(); return; }
    draw({ filterOnly: true }); // mêmes lignes : on les montre ou masque, sans les reconstruire
  };
  search.addEventListener('input', () => {
    clearTimeout(searchTimer);
    searchTimer = setTimeout(applySearch, SEARCH_DELAY);
  });
  search.addEventListener('search', applySearch); // effacement par la croix du champ
  search.addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); applySearch(); search.blur(); } });
  const bannerSlot = h('div', { class: 'banner-slot' });

  // Portée de la recherche : ce dossier, ou toute la bibliothèque (listes déjà consultées).
  const scopeBar = h('div', { class: 'scope-bar', role: 'group', 'aria-label': 'Portée de la recherche', hidden: true });
  const scopeButtons = [['folder', 'Ce dossier'], ['library', 'Toute la bibliothèque']].map(([value, label]) => h('button', {
    type: 'button', 'data-value': value, onclick: () => { scope = value; syncScope(); draw(); },
  }, label));
  scopeBar.append(...scopeButtons);
  const syncScope = () => {
    scopeBar.hidden = !search.value.trim();
    for (const b of scopeButtons) b.setAttribute('aria-pressed', String(b.dataset.value === scope));
    search.placeholder = scope === 'library' ? 'Rechercher dans la bibliothèque' : 'Rechercher dans ce dossier';
  };

  let videos0 = [];
  // Filtres : Tous, Favoris, Hors ligne, Non vus, puis les étiquettes.
  const filterBar = h('div', { class: 'filter-bar', role: 'group', 'aria-label': 'Filtrer les vidéos' });
  function syncFilters() {
    const chips = [['all', 'Tous'], ['fav', 'Favoris'], ['offline', 'Hors ligne'], ['unwatched', 'Non vus']];
    const tags = metaReady ? getAllTags(ctx.settings) : [];
    if (filter.startsWith('tag:') && !tags.some((t) => 'tag:' + t.tag === filter)) filter = 'all';
    filterBar.replaceChildren(
      ...chips.map(([value, label]) => h('button', {
        class: 'filter-chip', type: 'button', 'aria-pressed': String(filter === value),
        onclick: () => { filter = value; syncFilters(); draw(); },
      }, label)),
      ...tags.map((t) => h('button', {
        class: 'filter-chip tag', type: 'button', 'aria-pressed': String(filter === 'tag:' + t.tag),
        onclick: () => { filter = filter === 'tag:' + t.tag ? 'all' : 'tag:' + t.tag; syncFilters(); draw(); },
      }, t.tag)));
    filterBar.hidden = !videos0.length && filter === 'all';
  }

  // Sélection multiple.
  const selectBar = h('div', { class: 'select-bar', hidden: true });
  const batchBar = h('div', { class: 'batch-bar', role: 'toolbar', 'aria-label': 'Actions sur la sélection', hidden: true });
  const body = h('div', { class: 'browse-body' }, spinner());

  const page = h('section', { class: 'page browse' },
    nav, breadcrumbs(rel), h('label', { class: 'search' }, icon('search'), search), scopeBar, filterBar, selectBar, bannerSlot, body, batchBar);
  ctx.view.replaceChildren(page);

  // Glisser-déposer (Mac, iPad) : les fichiers déposés n'importe où dans la vue sont envoyés dans
  // ce dossier. Écouteurs sur la vue (toute la hauteur), retirés quand on quitte le dossier.
  const carriesFiles = (e) => !!(e.dataTransfer && Array.from(e.dataTransfer.types || []).includes('Files'));
  let dragDepth = 0;
  const dropOpts = { signal: ac.signal };
  const zone = ctx.view;
  zone.addEventListener('dragenter', (e) => {
    if (!carriesFiles(e)) return;
    e.preventDefault();
    dragDepth += 1;
    zone.classList.add('drop-target');
  }, dropOpts);
  zone.addEventListener('dragover', (e) => {
    if (!carriesFiles(e)) return;
    e.preventDefault();
    e.dataTransfer.dropEffect = 'copy';
  }, dropOpts);
  zone.addEventListener('dragleave', (e) => {
    if (!carriesFiles(e)) return;
    dragDepth = Math.max(0, dragDepth - 1);
    if (!dragDepth) zone.classList.remove('drop-target');
  }, dropOpts);
  zone.addEventListener('drop', (e) => {
    if (!carriesFiles(e)) return;
    e.preventDefault();
    dragDepth = 0;
    zone.classList.remove('drop-target');
    const { files, folders } = droppedFiles(e.dataTransfer);
    if (folders) toast(`${plural(folders, 'dossier ignoré', 'dossiers ignorés')} : déposez les fichiers qu’il contient, ou créez le dossier avec « + › Nouveau dossier ».`, { duration: 7000 });
    if (files.length) uploadDropped(ctx, rel, files, { getItems: folderOpts.getItems, onUploaded: folderOpts.onCreated });
  }, dropOpts);
  syncFilters();
  Promise.all([loadMetadata(), loadProgress(ctx.settings, null)]).then(() => {
    if (ac.signal.aborted) return;
    metaReady = true;
    syncFilters();
    decorateAll();
  }).catch(() => {});
  const offMeta = onMetadata(() => { if (!ac.signal.aborted) { syncFilters(); draw(); } });
  const offProgress = onProgress(() => { if (!ac.signal.aborted) decorateAll(); });

  load(false);

  async function load(force) {
    if (!force && !items) {
      const cached = await cachedListing(ctx.settings, rel);
      if (ac.signal.aborted) return;
      if (cached) setItems(cached.items);
    }
    refreshButton.classList.add('spinning');
    try {
      const fresh = await fetchListing(ctx.settings, rel, ac.signal);
      if (ac.signal.aborted) return false;
      bannerSlot.replaceChildren();
      setItems(fresh.items);
      return true;
    } catch (err) {
      if (ac.signal.aborted || err.name === 'AbortError') return false;
      if (items) {
        const cached = await cachedListing(ctx.settings, rel);
        const when = cached ? ` — liste enregistrée le ${fmtDateTime(cached.fetchedAt)}` : '';
        const reconnect = err.kind === 'auth'
          ? h('button', { class: 'chip-btn', type: 'button', onclick: () => startLogin(location.hash || '#/browse/') }, 'Se reconnecter')
          : null;
        bannerSlot.replaceChildren(banner('warn', err.kind === 'network' ? 'offline' : 'alert',
          (err.kind === 'network' ? 'Hors ligne' : err.message.replace(/[.\s]+$/, '')) + when + '.', reconnect));
      } else {
        body.replaceChildren(errorState(ctx, err, () => { body.replaceChildren(spinner()); load(true); }));
      }
    } finally {
      refreshButton.classList.remove('spinning');
    }
  }

  function setItems(next) {
    const sig = JSON.stringify(next.map((i) => [i.rel, i.size, i.mtime, i.fileid || i.folderid || 0]));
    if (sig === signature) return; // rien de neuf : on évite de redessiner (et de perdre le défilement)
    signature = sig;
    items = next;
    draw();
  }

  // Lignes conservées d'un affichage à l'autre (recherche, tri, liste/grille, actualisation) :
  // les vignettes déjà chargées restent en place, sans scintillement ni nouvelle lecture.
  const folderNodes = new Map(); // rel → { el, offline }
  const videoNodes = new Map(); // rel → { el, sig }
  let nodesFor = null; // liste « items » pour laquelle les lignes ont été créées

  const prefetchLink = null; // DAVidéo 2 : lien direct pCloud demandé d'avance ; kDrive n'en a pas

  const downloadAllShown = (shown) => {
    const btn = downloadAllButton(ctx, shown, items);
    btn._allVideos = videos0;
    return btn;
  };

  const openMore = async (item) => {
    const [entry] = await withSiblings([item]);
    openItemActions(ctx, entry.item, entry.siblings, {
      onDone: () => renamed(),
      onMetaChange: () => { syncFilters(); draw(); },
    });
  };

  function folderNode(item) {
    const offline = folderHasOffline(ctx, item.rel);
    const hit = folderNodes.get(item.rel);
    if (hit && hit.offline === offline) { hit.el._item = item; return hit.el; }
    const el = folderRow(ctx, item, openMore);
    el._item = item;
    folderNodes.set(item.rel, { el, offline });
    return el;
  }

  function videoNode(item, art) {
    const image = findArtwork(art, item);
    const sig = JSON.stringify([item.name, item.size, item.mtime, image ? image.rel : '']);
    const hit = videoNodes.get(item.rel);
    if (hit && hit.sig === sig) { hit.el._item = item; return hit.el; }
    if (hit && observer && observed.has(hit.el)) { observer.unobserve(hit.el); observed.delete(hit.el); }
    const el = videoRow(ctx, item, items, art, autoThumb, durLabel, prefetchLink, openMore);
    el._item = item;
    videoNodes.set(item.rel, { el, sig });
    return el;
  }

  /** Lignes retirées de la page : plus suivies par l'observateur. */
  function dropDetached() {
    if (!observer) return;
    for (const row of observed) {
      if (!row.isConnected) { observer.unobserve(row); observed.delete(row); }
    }
  }

  /** Recherche : montre ou masque les lignes déjà affichées, sans toucher aux vignettes. */
  const rowMatches = (row) => (!query || row.dataset.name.includes(query))
    && !(row.classList.contains('video') && row._item && !passesFilter(row._item));

  /** Filtre (Favoris, Hors ligne, Non vus, étiquette) : masque les vidéos qui ne correspondent pas. */
  function applySmartFilter() {
    if (filter === 'all') {
      // filtre retiré : réafficher les vidéos masquées par lui seul
      for (const row of body.querySelectorAll('.row.video[hidden]')) row.hidden = !rowMatches(row);
    }
    const rows = Array.from(body.querySelectorAll('.row.video'));
    let videos = 0;
    for (const row of rows) {
      row.hidden = !rowMatches(row);
      if (!row.hidden) videos += 1;
    }
    const section = body.querySelector('.section[data-kind="videos"]');
    const foldersVisible = Array.from(body.querySelectorAll('.row[data-name]:not(.video)')).filter((r) => !r.hidden).length;
    if (section && filter !== 'all') section.hidden = !videos && !rows.length ? true : false;
    const all = body.querySelector('[data-dl-all]');
    if (all && all._allVideos) {
      all._videos = all._allVideos.filter((v) => (!query || norm(v.name).includes(query)) && passesFilter(v));
      syncDownloadAll(all, ctx, all._videos);
    }
    const count = body.querySelector('[data-video-count]');
    if (count) count.textContent = plural(videos, 'vidéo', 'vidéos');
    const none = body.querySelector('[data-no-result]');
    if (rows.length && !videos && !foldersVisible) {
      const msg = query ? 'Aucun élément ne correspond à « ' + search.value.trim() + ' ».' : 'Aucune vidéo ne correspond à ce filtre.';
      const empty = emptyState('search', 'Aucun résultat', msg);
      empty.dataset.noResult = '';
      if (none) none.replaceWith(empty); else body.append(empty);
    } else if (none && (videos || foldersVisible)) none.remove();
  }

  function applyFilter() {
    const rows = Array.from(body.querySelectorAll('.row[data-name]'));
    if (!rows.length) return false;
    let folders = 0;
    let videos = 0;
    for (const row of rows) {
      const match = rowMatches(row);
      row.hidden = !match;
      if (match && row.classList.contains('video')) videos += 1;
      else if (match) folders += 1;
    }
    for (const section of body.querySelectorAll('.section[data-kind]')) {
      section.hidden = section.dataset.kind === 'videos' ? !videos : !folders;
    }
    // « Tout télécharger » ne porte que sur les vidéos affichées, comme avant.
    const all = body.querySelector('[data-dl-all]');
    if (all && all._allVideos) {
      all._videos = query ? all._allVideos.filter((v) => norm(v.name).includes(query)) : all._allVideos;
      syncDownloadAll(all, ctx, all._videos);
    }
    const count = body.querySelector('[data-video-count]');
    if (count) count.textContent = plural(videos, 'vidéo', 'vidéos');
    const none = body.querySelector('[data-no-result]');
    if (!folders && !videos) {
      const empty = emptyState('search', 'Aucun résultat', `Aucun élément ne correspond à « ${search.value.trim()} ».`);
      empty.dataset.noResult = '';
      if (none) none.replaceWith(empty); else body.append(empty);
    } else if (none) none.remove();
    return true;
  }

  const isOffline = (item) => {
    const rec = ctx.dm.get(fileId(ctx.settings, item.rel));
    return !!(rec && rec.status === 'done');
  };

  /** La vidéo passe-t-elle le filtre choisi (Favoris, Hors ligne, Non vus, étiquette) ? */
  function passesFilter(item) {
    if (filter === 'all') return true;
    if (filter === 'fav') return isFavorite(ctx.settings, item);
    if (filter === 'offline') return isOffline(item);
    if (filter === 'unwatched') { const rec = getProgress(ctx.settings, item); return !(rec && rec.watched); }
    if (filter.startsWith('tag:')) {
      const tag = norm(filter.slice(4));
      return getMeta(ctx.settings, item).tags.some((t) => norm(t) === tag);
    }
    return true;
  }

  /** Pastilles « Vu », ★, étiquettes, barre de progression et case de sélection (dossiers et vidéos). */
  function decorateRow(row) {
    const item = row._item;
    if (!item) return;
    const main = row.querySelector('.row-main');
    if (row.classList.contains('video')) {
      const bodyEl = row.querySelector('.row-body');
      const thumb = row.querySelector('.thumb');
      if (bodyEl && thumb) {
        row.querySelectorAll('.seen-badge, .fav-mark, .row-tags, .watch-progress').forEach((el) => el.remove());
        const rec = getProgress(ctx.settings, item);
        if (rec && rec.watched) thumb.append(h('span', { class: 'seen-badge', title: 'Vue' }, icon('check'), 'Vu'));
        else if (rec && progressRatio(rec) > 0.01) {
          const fill = h('i');
          fill.style.width = Math.round(progressRatio(rec) * 100) + '%';
          thumb.append(h('span', { class: 'watch-progress', 'aria-hidden': 'true' }, fill));
        }
        const meta = getMeta(ctx.settings, item);
        const title = bodyEl.querySelector('.row-title');
        if (meta.fav && title) title.prepend(h('span', { class: 'fav-mark', title: 'Favori', 'aria-label': 'Favori' }, '★ '));
        if (meta.tags.length) bodyEl.append(h('span', { class: 'row-tags' }, meta.tags.map((t) => h('span', { class: 'tag-pill' }, t))));
      }
    }
    // Sélection multiple (dossiers et vidéos, en liste comme en vignettes)
    let check = row.querySelector('.select-check');
    if (selecting) {
      if (!check) {
        check = h('span', { class: 'select-check', 'aria-hidden': 'true' }, icon('check'));
        row.prepend(check);
      }
      const on = selected.has(item.rel);
      row.classList.toggle('selected', on);
      row.setAttribute('aria-selected', String(on));
    } else {
      if (check) check.remove();
      row.classList.remove('selected');
      row.removeAttribute('aria-selected');
    }
    if (main) main.tabIndex = selecting ? -1 : 0;
  }

  function decorateAll() {
    for (const row of body.querySelectorAll('.row.video, .row.folder')) decorateRow(row);
  }

  // En sélection, toucher un dossier ou une vidéo le coche au lieu de l'ouvrir.
  body.addEventListener('click', (e) => {
    if (!selecting) return;
    const row = e.target.closest && e.target.closest('.row.video, .row.folder');
    if (!row || !row._item) return;
    e.preventDefault();
    e.stopPropagation();
    const relKey = row._item.rel;
    if (selected.has(relKey)) selected.delete(relKey); else selected.add(relKey);
    decorateRow(row);
    syncSelection();
  }, { capture: true });

  function setSelecting(on) {
    selecting = on;
    if (!on) selected.clear();
    selectButton.classList.toggle('active', on);
    selectButton.setAttribute('aria-pressed', String(on));
    document.body.classList.toggle('selecting', on);
    draw();
  }

  const selectedItems = () => {
    const pool = libraryEntries && scope === 'library' && query ? libraryEntries : (items || []);
    const byRel = new Map((items || []).map((i) => [i.rel, i]));
    for (const i of pool) if (!byRel.has(i.rel)) byRel.set(i.rel, i);
    return Array.from(selected).map((r) => byRel.get(r)).filter(Boolean);
  };

  function syncSelection() {
    selectBar.hidden = !selecting;
    batchBar.hidden = !selecting;
    if (!selecting) return;
    const visibleRows = Array.from(body.querySelectorAll('.row.video, .row.folder')).filter((r) => !r.hidden && r._item);
    const hasVideosInView = visibleRows.some((r) => !r._item.isDir);
    const allSelected = visibleRows.length > 0 && visibleRows.every((r) => selected.has(r._item.rel));
    selectBar.replaceChildren(
      h('span', { class: 'select-count', 'aria-live': 'polite' }, selected.size ? plural(selected.size, 'sélectionné', 'sélectionnés') : 'Aucun élément sélectionné'),
      h('button', { class: 'chip-btn', type: 'button', onclick: () => {
        for (const r of visibleRows) { if (allSelected) selected.delete(r._item.rel); else selected.add(r._item.rel); }
        decorateAll();
        syncSelection();
      } }, allSelected ? 'Tout désélectionner' : 'Tout sélectionner'),
      h('button', { class: 'chip-btn', type: 'button', onclick: () => setSelecting(false) }, 'OK'));

    const chosen = selectedItems();
    const chosenVideos = chosen.filter((i) => !i.isDir);
    const notDone = chosenVideos.filter((v) => { const rec = ctx.dm.get(fileId(ctx.settings, v.rel)); return !(rec && rec.status === 'done'); });
    const done = chosenVideos.filter((v) => isOffline(v));
    const allFav = chosenVideos.length > 0 && chosenVideos.every((v) => isFavorite(ctx.settings, v));
    const action = (iconName, label, fn, disabled, extra = '') => h('button', {
      class: 'batch-btn' + extra, type: 'button', disabled: disabled || !chosen.length, onclick: fn,
      'data-online-only': ['edit', 'folder', 'trash'].includes(iconName) && label !== 'Hors ligne' ? '' : null,
    }, icon(iconName), h('span', null, label));

    const buttons = [];
    if (hasVideosInView || chosenVideos.length) {
      buttons.push(
        action('download', 'Télécharger', () => batchDownload(notDone), !notDone.length),
        action('trash', 'Hors ligne', () => batchRemoveOffline(done), !done.length),
        action('star', allFav ? 'Retirer ★' : 'Favori', () => batchFavorite(chosenVideos, !allFav), !chosenVideos.length),
        action('tag', 'Étiquettes', () => openTagsSheet(ctx, chosenVideos, { onDone: () => { syncFilters(); draw(); } }), !chosenVideos.length),
      );
    }
    if (fileOpsAvailable(ctx)) {
      if (chosen.length === 1) {
        buttons.push(action('edit', 'Renommer', async () => {
          const [entry] = await withSiblings(chosen);
          openRenameSheet(ctx, entry.item, entry.siblings, { onDone: () => { setSelecting(false); renamed(); } });
        }, false));
      }
      buttons.push(
        action('folder', 'Déplacer', async () => {
          const entries = await withSiblings(chosen);
          startMove(ctx, entries, { onDone: () => { setSelecting(false); renamed(); } });
        }, false),
        action('trash', 'Supprimer', async () => {
          const entries = await withSiblings(chosen);
          startTrash(ctx, entries, { onDone: () => { setSelecting(false); renamed(); } });
        }, false, ' danger'),
      );
    }
    batchBar.replaceChildren(...buttons);
  }

  /** Vidéos choisies avec la liste de leur dossier (pour emporter sous-titres et affiches). */
  async function withSiblings(chosen) {
    const out = [];
    for (const item of chosen) {
      const folder = parentOf(item.rel);
      let siblings = folder === rel ? items : null;
      if (!siblings) {
        const cached = await cachedListing2(ctx.settings, folder).catch(() => null);
        siblings = cached ? cached.items : [item];
      }
      out.push({ item, siblings });
    }
    return out;
  }

  async function batchDownload(list) {
    if (!list.length) return;
    const total = list.reduce((sum, v) => sum + (v.size || 0), 0);
    if (!confirm(list.length === 1 ? `Télécharger « ${list[0].name} » (${fmtBytes(total)}) ?` : `Télécharger ${list.length} vidéos (${fmtBytes(total)}) ?`)) return;
    if (!(await enoughSpace(total))) return;
    for (const item of list) {
      const rec = ctx.dm.get(fileId(ctx.settings, item.rel));
      if (rec && (rec.status === 'paused' || rec.status === 'error')) { ctx.dm.resume(rec.id); continue; }
      const siblings = items || [];
      await ctx.dm.add(ctx.settings, item, { subs: findSubtitles(siblings, item) });
    }
    toast(list.length === 1 ? '1 vidéo ajoutée à la file d’attente.' : `${list.length} vidéos ajoutées à la file d’attente.`);
    setSelecting(false);
  }

  async function batchRemoveOffline(list) {
    if (!list.length) return;
    if (!confirm(`Supprimer ${plural(list.length, 'copie hors ligne', 'copies hors ligne')} de cet appareil ?
Les fichiers restent sur votre kDrive.`)) return;
    for (const item of list) await ctx.dm.remove(fileId(ctx.settings, item.rel));
    toast('Copies hors ligne supprimées.');
    setSelecting(false);
  }

  async function batchFavorite(list, fav) {
    for (const item of list) await toggleFavorite(ctx.settings, item, fav);
    toast(fav ? 'Ajouté aux favoris.' : 'Retiré des favoris.');
  }

  /** Toutes les listes de dossiers enregistrées de cette bibliothèque. */
  async function loadLibraryEntries() {
    const prefix = profileKey(ctx.settings) + '|';
    let rows = [];
    try { rows = await db.getAll('listings'); } catch (_) { rows = []; }
    const out = [];
    const seen = new Set();
    for (const entry of rows) {
      if (!entry || typeof entry.key !== 'string' || !entry.key.startsWith(prefix)) continue;
      for (const item of entry.items || []) {
        if (!(item.isDir || item.kind === 'video') || seen.has(item.rel) || item.rel === appFolder) continue;
        seen.add(item.rel);
        out.push(item);
      }
    }
    libraryEntries = out;
  }

  const folderPathLabel = (itemRel) => {
    const parts = segments(parentOf(itemRel)).map(displayDecode);
    return ['Bibliothèque', ...parts].join(' › ');
  };

  /** Résultats dans toute la bibliothèque : dossiers puis vidéos, avec leur dossier parent. */
  function drawLibraryResults() {
    if (!libraryEntries) {
      body.replaceChildren(spinner());
      loadLibraryEntries().then(() => { if (!ac.signal.aborted && scope === 'library' && query) drawLibraryResults(); });
      return;
    }
    const words = query.split(/\s+/).filter(Boolean);
    const found = libraryEntries.filter((i) => {
      const n = norm(i.name);
      if (!words.every((w) => n.includes(w))) return false;
      return i.isDir || passesFilter(i);
    });
    const sorted = sortItems(found, ctx.prefs.sort);
    if (!sorted.length) {
      body.replaceChildren(emptyState('search', 'Aucun résultat', 'Aucun élément ne correspond à « ' + search.value.trim() + ' » dans les dossiers déjà consultés.'));
      syncSelection();
      return;
    }
    const rows = sorted.map((item) => {
      const path = h('span', { class: 'row-sub' }, folderPathLabel(item.rel));
      const more = h('button', {
        class: 'icon-btn more-btn', type: 'button', 'aria-label': 'Actions pour ' + item.name, title: 'Actions',
        onclick: (e) => { e.preventDefault(); e.stopPropagation(); openMore(item); },
      }, icon('more'));
      if (item.isDir) {
        const row = h('div', { class: 'row folder', 'data-folder-rel': item.rel, 'data-rel': item.rel },
          h('a', { class: 'row-main', href: '#/browse/' + item.rel },
            h('span', { class: 'row-icon folder' }, icon('folder')),
            h('span', { class: 'row-body' }, h('span', { class: 'row-title' }, item.name), path),
            icon('chevron', 'row-chevron')),
          more);
        row._item = item;
        decorateRow(row);
        return row;
      }
      const link = h('a', { class: 'row-main', href: '#/play/' + item.rel },
        h('span', { class: 'thumb' }, icon('film')),
        h('span', { class: 'row-body' }, h('span', { class: 'row-title' }, item.name), path));
      if (prefetchLink) link.addEventListener('pointerdown', () => prefetchLink(item), { passive: true });
      const row = h('div', { class: 'row video', 'data-rel': item.rel }, link, more);
      row._item = item;
      decorateRow(row);
      return row;
    });
    body.replaceChildren(h('div', { class: 'section' },
      h('div', { class: 'section-head' }, h('h2', { class: 'section-title' }, plural(sorted.length, 'résultat', 'résultats') + ' dans la bibliothèque')),
      h('div', { class: 'list' }, rows)));
    syncSelection();
  }

  function draw({ filterOnly = false } = {}) {
    if (!items) return;
    if (scope === 'library' && query) {
      libraryEntries = null; // relire : les listes ont pu changer
      drawLibraryResults();
      return;
    }
    if (nodesFor !== items) {
      folderNodes.clear();
      videoNodes.clear();
      nodesFor = items;
    }
    if (filterOnly && query && applyFilter()) { applySmartFilter(); decorateAll(); syncSelection(); return; }
    if (filterOnly && !query && body.querySelector('.row[hidden], [data-no-result]')) {
      // recherche effacée : on réaffiche tout sans reconstruire
      if (applyFilter()) return;
    }
    const visible = items.filter((i) => (i.isDir || i.kind === 'video') && i.rel !== appFolder);
    const hidden = items.length - visible.length;
    // Toutes les lignes sont créées ; la recherche ne fait que masquer celles qui ne correspondent pas.
    const matches = (i) => !query || norm(i.name).includes(query);
    const sorted = sortItems(visible, ctx.prefs.sort);
    const folders = sorted.filter((i) => i.isDir);
    const videos = sorted.filter((i) => !i.isDir);
    const shownFolders = folders.filter(matches);
    const shownVideos = videos.filter(matches);
    videos0 = videos;
    selectButton.hidden = !folders.length && !videos.length;
    filterBar.hidden = !videos.length && filter === 'all';
    const art = artworkIndex(items);
    const listClass = ctx.prefs.view === 'grid' ? 'list grid' : 'list';

    const parts = [];
    if (folders.length) {
      parts.push(h('div', { class: 'section' },
        h('div', { class: listClass + ' folders' }, folders.map((f) => folderNode(f)))));
      parts[parts.length - 1].dataset.kind = 'folders';
    }
    if (videos.length) {
      parts.push(h('div', { class: 'section' },
        h('div', { class: 'section-head' },
          h('h2', { class: 'section-title', 'data-video-count': '' }, plural(shownVideos.length, 'vidéo', 'vidéos')),
          h('div', { class: 'section-actions' },
            renameAvailable(ctx) ? renameButton(ctx, rel, { onDone: renamed }) : null,
            downloadAllShown(shownVideos))),
        h('div', { class: listClass }, videos.map((v) => videoNode(v, art)))));
      parts[parts.length - 1].dataset.kind = 'videos';
    }
    if (!shownFolders.length && !shownVideos.length && (folders.length || videos.length)) {
      const empty = emptyState('search', 'Aucun résultat', 'Aucun élément ne correspond à « ' + search.value.trim() + ' ».');
      empty.dataset.noResult = '';
      parts.push(empty);
    } else if (!folders.length && !videos.length) {
      parts.push(emptyState('folder', 'Aucune vidéo ici', hidden ? `${plural(hidden, 'autre fichier masqué', 'autres fichiers masqués')} (non vidéo).` : 'Ce dossier est vide.',
          [h('button', { class: 'btn', type: 'button', 'data-online-only': '', onclick: () => openUpload(ctx, rel, { getItems: folderOpts.getItems, onUploaded: folderOpts.onCreated }) }, icon('upload'), 'Envoyer des fichiers'),
            h('button', { class: 'btn', type: 'button', 'data-online-only': '', onclick: () => openNewFolder(ctx, rel, folderOpts) }, icon('folder-plus'), 'Nouveau dossier')]));
    }
    body.replaceChildren(...parts.filter(Boolean));
    for (const row of body.querySelectorAll('.row[data-name]')) row.hidden = !rowMatches(row);
    if (query) {
      const fs = body.querySelector('.section[data-kind="folders"]');
      const vs = body.querySelector('.section[data-kind="videos"]');
      if (fs) fs.hidden = !shownFolders.length;
      if (vs) vs.hidden = !shownVideos.length;
    }
    applySmartFilter();
    decorateAll();
    syncSelection();
    dropDetached();
    if (!painted) {
      painted = true;
      ctx.restoreScroll();
    }
  }

  return () => {
    ac.abort();
    ctx.view.classList.remove('drop-target');
    offMeta();
    offProgress();
    document.body.classList.remove('selecting');
    clearTimeout(searchTimer);
    offDuration();
    if (observer) observer.disconnect();
    clearThumbQueue();
  };
}

function breadcrumbs(rel) {
  const segs = segments(rel);
  if (segs.length < 2) return null;
  const parts = [h('a', { href: '#/browse/' }, 'Bibliothèque')];
  let acc = '';
  for (const seg of segs.slice(0, -1)) {
    acc += seg + '/';
    parts.push(h('span', { class: 'sep', 'aria-hidden': 'true' }, '›'), h('a', { href: '#/browse/' + acc }, displayDecode(seg)));
  }
  return h('nav', { class: 'crumbs', 'aria-label': 'Emplacement' }, parts);
}

function folderRow(ctx, item, onMore) {
  const offline = folderHasOffline(ctx, item.rel);
  const link = h('a', { class: 'row-main', href: '#/browse/' + item.rel },
    h('span', { class: 'row-icon folder' },
      icon('folder'),
      h('span', { class: 'folder-offline', hidden: !offline, title: 'Contient des vidéos hors ligne',
        'aria-label': 'Contient des vidéos hors ligne' }, icon('check'))),
    h('span', { class: 'row-body' }, h('span', { class: 'row-title' }, item.name)),
    icon('chevron', 'row-chevron'));
  const more = onMore ? h('button', {
    class: 'icon-btn more-btn', type: 'button', 'aria-label': 'Actions pour ' + item.name, title: 'Actions',
    onclick: (e) => { e.preventDefault(); e.stopPropagation(); onMore(item); },
  }, icon('more')) : null;
  return h('div', { class: 'row folder', 'data-folder-rel': item.rel, 'data-name': norm(item.name), 'data-rel': item.rel },
    link,
    more);
}

function videoRow(ctx, item, items, art, autoThumb, durLabel, prefetchLink, onMore) {
  const image = findArtwork(art, item); // affiche « Film.jpg » : elle sert de vignette à la vidéo
  const job = thumbJob(ctx, item, image);
  const ext = extOf(item.name).toUpperCase();
  const playable = ctx.canPlay(mimeFor(item.name));

  const thumb = h('span', { class: 'thumb' },
    icon('film'),
    h('span', { class: 'ext' + (playable ? '' : ' warn'), title: playable ? '' : 'Format probablement non lisible' }, ext),
    durLabel ? durLabel(item) : null);

  const size = item.size ? fmtBytes(item.size) : '';
  const sub = h('span', { class: 'row-sub' },
    h('span', { class: 'meta-list' }, [size, item.mtime ? fmtDate(item.mtime) : ''].filter(Boolean).join(' · ')),
    h('span', { class: 'meta-grid' }, [ext, size].filter(Boolean).join(' · ')));

  const extras = () => ({ subs: findSubtitles(items, item), thumb: job });

  const link = h('a', { class: 'row-main', href: '#/play/' + item.rel },
      thumb,
      h('span', { class: 'row-body' }, h('span', { class: 'row-title' }, item.name), sub));
  if (prefetchLink) link.addEventListener('pointerdown', () => prefetchLink(item), { passive: true });
  const more = onMore ? h('button', {
    class: 'icon-btn more-btn', type: 'button', 'aria-label': 'Actions pour ' + item.name, title: 'Actions',
    onclick: (e) => { e.preventDefault(); e.stopPropagation(); onMore(item); },
  }, icon('more')) : null;
  const row = h('div', { class: 'row video', 'data-name': norm(item.name), 'data-rel': item.rel },
    link,
    downloadButton(ctx, item, { extras }),
    more);
  if (autoThumb) autoThumb(row, thumb, job);
  return row;
}

function errorState(ctx, err, retry) {
  const actions = [];
  if (err.kind === 'auth') {
    actions.push(h('button', { class: 'btn primary', type: 'button', onclick: () => startLogin(location.hash || '#/browse/') }, 'Se reconnecter à kDrive'));
  } else {
    actions.push(h('button', { class: 'btn', type: 'button', onclick: retry }, 'Réessayer'));
    if (err.kind === 'notfound') actions.push(h('a', { class: 'btn', href: '#/browse/' }, 'Bibliothèque'));
  }
  return emptyState(err.kind === 'network' ? 'offline' : 'alert',
    err.kind === 'auth' ? 'Connexion à kDrive à refaire' : 'Impossible d’afficher ce dossier', err.message, actions);
}
