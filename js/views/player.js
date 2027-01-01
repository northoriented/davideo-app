/* DAVidéo — vue Lecteur : lecture en streaming ou hors ligne, sous-titres, épisode suivant,
 * reprise là où la vidéo a été quittée.
 * Lecture du fichier d'origine sur kDrive par le relais du service worker (il ajoute
 * l'identification WebDAV et les plages d'octets), ou copie de l'appareil si la vidéo est
 * téléchargée. */

import { h, icon, fmtBytes, fmtDate, fmtDuration, navBar, toast, banner } from '../ui.js';
import { SPEEDS, normalizeSpeed, fmtSpeedLabel, skipBy, togglePlay, changeVolume, toggleMute, toggleFullscreen, pipSupported, pipActive, togglePip, isTypingTarget } from '../player-controls.js';
import { cachedListing, fetchListing, sortItems, artworkIndex, findArtwork, streamUrl, offlineUrl } from '../library.js';
import { fetchVtt, findSubtitles } from '../subtitles.js';
import { downloadButton } from '../components.js';
import { thumbKey, storedThumb, requestThumb } from '../thumbnails.js';
import { rememberDuration } from '../durations.js';
import { noteSource, connected, startLogin, apiPath } from '../drive.js';
import { loadProgress, getProgress, saveProgress, setWatched, resumeAt, progressRatio, SAVE_INTERVAL } from '../positions.js';
import { loadMetadata, getMeta, toggleFavorite } from '../metadata.js';
import { openTagsSheet, openSheet } from '../sheets.js';

const { db, fileId, parentOf, nameOf, extOf, mimeFor, profileKey } = self.DAV;

const itemFromRecord = (rec) => ({
  rel: rec.rel, name: rec.name, size: rec.size, mtime: rec.mtime, isDir: false, kind: 'video', fileid: rec.fileid || undefined,
});

export function renderPlayer(ctx, { rel, offlineId }) {
  const video = ctx.video; // même élément d'une vue à l'autre : iOS conserve l'autorisation de lecture
  const ac = new AbortController();
  const on = (target, type, fn) => target.addEventListener(type, fn, { signal: ac.signal });
  let current = null;
  let token = 0;
  let blobUrls = [];
  const swPossible = !!(ctx.env.serviceWorker && !ctx.swFailed);
  let viaWorker = swPossible; // false : service worker indisponible (seule une copie de l'appareil se lit alors)
  let lastTime = 0; // dernière position connue (reprise après une coupure)
  let wantPlay = false; // lecture demandée ; une pause provoquée par une erreur ne l'annule pas
  let pendingSeek = null; // position à rétablir quand la nouvelle source sera prête

  const folderRel = offlineId ? '' : parentOf(rel);
  const back = offlineId
    ? { label: 'Téléchargements', onClick: () => ctx.back('#/downloads') }
    : { label: folderRel ? nameOf(folderRel) : 'Bibliothèque', onClick: () => ctx.back('#/browse/' + folderRel) };

  const title = h('h2', { class: 'player-title' });
  const meta = h('p', { class: 'player-meta' });
  const notices = h('div', { class: 'player-notices' });
  const actions = h('div', { class: 'player-actions' });
  const episodes = h('div', { class: 'episodes' });
  let speedSelect = null;
  let pipButton = null;
  const controls = buildControls();
  const stage = h('div', { class: 'stage' });
  ctx.view.replaceChildren(h('section', { class: 'page player' },
    navBar({ title: '', back }), stage, h('div', { class: 'player-info' }, title, meta, controls, notices, actions, episodes)));

  ctx.applyVideoPrefs();
  stage.append(video);

  on(video, 'loadedmetadata', () => {
    applyResume();
    syncLoopButton();
  });
  on(video, 'loadedmetadata', () => {
    applySpeed();
    if (current) rememberDuration(ctx.settings, current.item, video.duration);
  });
  on(video, 'play', applySpeed); // certains navigateurs remettent la vitesse à 1× au changement de source
  on(video, 'ratechange', () => {
    // Vitesse changée ailleurs (menu du lecteur natif) : on la retient.
    const rate = normalizeSpeed(video.playbackRate);
    if (video.playbackRate === rate && rate !== currentSpeed()) {
      ctx.setPref('speed', rate);
      syncSpeed();
    }
  });
  on(video, 'ended', () => { saveNow(true); onEnded(); });
  on(video, 'pause', () => saveNow());
  on(document, 'visibilitychange', () => { if (document.visibilityState === 'hidden') saveNow(); });
  on(window, 'pagehide', () => saveNow());
  on(video, 'error', onError);
  const track = () => {
    if (video.currentTime > 0) lastTime = video.currentTime;
    checkLoop();
    if (Date.now() - lastSaved >= SAVE_INTERVAL) saveNow();
  };
  on(video, 'timeupdate', track);
  on(video, 'seeking', track); // position visée, même si la requête qui suit échoue
  on(video, 'play', () => { wantPlay = true; });
  on(video, 'pause', () => { if (!video.error) wantPlay = false; }); // Chromium met en pause avant l'événement error

  /* ------------------------------------------------ commandes du lecteur (2.1.0) */

  function currentSpeed() { return normalizeSpeed(ctx.prefs.speed); }
  function applySpeed() {
    const rate = currentSpeed();
    try {
      if (video.defaultPlaybackRate !== rate) video.defaultPlaybackRate = rate;
      if (video.playbackRate !== rate) video.playbackRate = rate;
    } catch (_) { /* vitesse refusée */ }
  }
  function setSpeed(rate) {
    ctx.setPref('speed', normalizeSpeed(rate));
    applySpeed();
    syncSpeed();
  }
  function stepSpeed(direction) {
    const i = SPEEDS.indexOf(currentSpeed());
    const next = SPEEDS[Math.min(SPEEDS.length - 1, Math.max(0, i + direction))];
    setSpeed(next);
    toast('Vitesse : ' + fmtSpeedLabel(next), { key: 'speed', duration: 1500 });
  }

  function syncSpeed() {
    if (!speedSelect) return;
    speedSelect.value = String(currentSpeed());
    const label = speedSelect.parentElement && speedSelect.parentElement.querySelector('.pc-speed-label');
    if (label) label.textContent = fmtSpeedLabel(currentSpeed());
  }
  function syncPip() {
    if (pipButton) pipButton.setAttribute('aria-pressed', String(pipActive(video)));
  }

  function buildControls() {
    const skip = (seconds, label) => h('button', {
      class: 'pc-btn', type: 'button', 'aria-label': (seconds < 0 ? 'Reculer de ' : 'Avancer de ') + Math.abs(seconds) + ' secondes',
      onclick: () => skipBy(video, seconds),
    }, label);
    speedSelect = h('select', { 'aria-label': 'Vitesse de lecture' },
      SPEEDS.map((r) => h('option', { value: String(r) }, fmtSpeedLabel(r))));
    speedSelect.value = String(currentSpeed());
    speedSelect.addEventListener('change', () => setSpeed(Number(speedSelect.value)));
    const speed = h('label', { class: 'pc-speed', title: 'Vitesse de lecture' },
      h('span', { class: 'pc-speed-label', 'aria-hidden': 'true' }, 'Vitesse'), speedSelect);
    // Le libellé du bouton montre la vitesse choisie.
    const showLabel = () => { speed.querySelector('.pc-speed-label').textContent = fmtSpeedLabel(currentSpeed()); };
    speedSelect.addEventListener('change', showLabel);
    showLabel();

    const children = [
      h('div', { class: 'pc-group', role: 'group', 'aria-label': 'Reculer' }, skip(-30, '−30 s'), skip(-10, '−10 s')),
      h('div', { class: 'pc-group', role: 'group', 'aria-label': 'Avancer' }, skip(10, '+10 s'), skip(30, '+30 s')),
      speed,
    ];
    if (pipSupported(video)) {
      pipButton = h('button', {
        class: 'pc-btn pc-pip', type: 'button', 'aria-pressed': 'false', 'aria-label': 'Image dans l’image', title: 'Image dans l’image',
        onclick: () => togglePip(video).then(syncPip, () => {}),
      }, icon('pip'), h('span', null, 'PiP'));
      children.push(h('div', { class: 'pc-group' }, pipButton));
      on(video, 'enterpictureinpicture', syncPip);
      on(video, 'leavepictureinpicture', syncPip);
      on(video, 'webkitpresentationmodechanged', syncPip);
    }
    const fine = window.matchMedia && window.matchMedia('(hover: hover) and (pointer: fine)').matches;
    if (fine) {
      children.push(h('p', { class: 'pc-hint' },
        'Clavier : Espace lecture/pause · ←/→ ±10 s · Maj+←/→ ±30 s · ↑/↓ volume · M son · F plein écran'
        + (pipButton ? ' · P image dans l’image' : '') + ' · [ ] vitesse · 0 vitesse normale · N suivante · B précédente'));
    }
    return h('div', { class: 'player-controls' }, children);
  }

  const onKey = (e) => {
    if (e.defaultPrevented || e.metaKey || e.ctrlKey || e.altKey || isTypingTarget(e.target)) return;
    if (document.querySelector('.sheet-backdrop, .menu-backdrop')) return;
    const key = e.key;
    let handled = true;
    if (key === ' ' || key === 'Spacebar') togglePlay(video);
    else if (key === 'ArrowLeft') skipBy(video, e.shiftKey ? -30 : -10);
    else if (key === 'ArrowRight') skipBy(video, e.shiftKey ? 30 : 10);
    else if (key === 'ArrowUp') changeVolume(video, 0.1);
    else if (key === 'ArrowDown') changeVolume(video, -0.1);
    else if (key === 'm' || key === 'M') toggleMute(video);
    else if (key === 'f' || key === 'F') toggleFullscreen(video, stage);
    else if ((key === 'p' || key === 'P') && pipButton) togglePip(video).then(syncPip, () => {});
    else if (key === '[') stepSpeed(-1);
    else if (key === ']') stepSpeed(1);
    else if (key === '0') setSpeed(1);
    else if ((key === 'n' || key === 'N') && !e.shiftKey) { const { next } = neighbours(); if (next) go(next, true); }
    else if ((key === 'b' || key === 'B') && !e.shiftKey) { const { prev } = neighbours(); if (prev) go(prev, true); }
    else handled = false;
    if (handled) e.preventDefault();
  };
  document.addEventListener('keydown', onKey, { signal: ac.signal });
  applySpeed();

  /* ------------------------------------- progression, « Vu », boucle A-B, infos (2.2) */

  let lastSaved = 0;
  let resumeApplied = false;
  let loopA = null;
  let loopB = null;
  let abButton = null;
  const progressSlot = h('div', { class: 'player-progress' });
  controls.after(progressSlot);

  const progressItem = (entry) => ({ rel: entry.item.rel, fileid: entry.item.fileid });

  function saveNow(ended = false) {
    if (!current || !video.getAttribute('src')) return;
    const duration = video.duration;
    if (!(duration > 0) || !Number.isFinite(duration)) return;
    const position = ended ? duration : video.currentTime;
    if (!(position > 0) && !ended) return;
    lastSaved = Date.now();
    const entry = current;
    saveProgress(ctx.settings, progressItem(entry), position, duration).then(() => {
      if (current === entry) renderProgress();
    }).catch(() => {});
  }

  function applyResume() {
    if (resumeApplied || !current || pendingSeek) { resumeApplied = true; return; }
    resumeApplied = true;
    const at = resumeAt(ctx.settings, progressItem(current), ctx.prefs.resume !== false);
    if (at > 0) {
      try { video.currentTime = at; } catch (_) { /* position refusée */ }
      toast('Reprise à ' + fmtDuration(at), { key: 'resume', duration: 5000, action: 'Depuis le début', onAction: () => { try { video.currentTime = 0; } catch (_) { /* ignoré */ } } });
    }
  }

  function renderProgress() {
    if (!current) { progressSlot.replaceChildren(); return; }
    const rec = getProgress(ctx.settings, progressItem(current));
    const parts = [];
    if (rec && rec.watched) parts.push(h('span', { class: 'seen-badge' }, icon('check'), 'Vu'));
    else if (rec && progressRatio(rec) > 0) {
      const pct = Math.round(progressRatio(rec) * 100);
      const fill = h('i');
      fill.style.width = pct + '%';
      parts.push(h('span', { class: 'meter thin progress-meter', 'aria-label': 'Progression : ' + pct + ' %' }, fill),
        h('span', { class: 'progress-text' }, 'Arrêt à ' + fmtDuration(rec.position) + ' · ' + pct + ' %'));
    }
    progressSlot.replaceChildren(...(parts.length ? [h('div', { class: 'progress-line' }, parts)] : []));
  }

  // Boucle A-B : 1er appui = point A, 2e = point B (la boucle démarre), 3e = arrêt.
  function clearLoop() {
    loopA = null;
    loopB = null;
    syncLoopButton();
  }
  function syncLoopButton() {
    if (!abButton) return;
    const label = loopA === null ? 'A-B' : loopB === null ? 'A ▸ …' : 'A-B ↻';
    abButton.textContent = label;
    abButton.classList.toggle('on', loopA !== null);
    abButton.setAttribute('aria-pressed', String(loopB !== null));
    abButton.setAttribute('aria-label', loopA === null ? 'Boucle A-B : définir le point A'
      : loopB === null ? 'Boucle A-B : définir le point B (A à ' + fmtDuration(loopA) + ')'
        : 'Boucle A-B active de ' + fmtDuration(loopA) + ' à ' + fmtDuration(loopB) + ' : arrêter');
  }
  function pressLoop() {
    if (!video.getAttribute('src')) return;
    if (loopA === null) {
      loopA = video.currentTime;
      toast('Point A : ' + fmtDuration(loopA), { key: 'ab', duration: 1500 });
    } else if (loopB === null) {
      const t = video.currentTime;
      if (t <= loopA + 0.3) { toast('Le point B doit être après le point A.', { key: 'ab' }); return; }
      loopB = t;
      toast('Boucle de ' + fmtDuration(loopA) + ' à ' + fmtDuration(loopB), { key: 'ab', duration: 2000 });
    } else {
      loopA = null;
      loopB = null;
      toast('Boucle A-B arrêtée', { key: 'ab', duration: 1500 });
    }
    syncLoopButton();
  }
  function checkLoop() {
    if (loopA === null || loopB === null) return;
    if (video.currentTime >= loopB || video.currentTime < loopA - 1) {
      try { video.currentTime = loopA; } catch (_) { /* ignoré */ }
    }
  }

  function sourceLabel(entry) {
    const rec = ctx.dm.get(entry.id);
    if ((rec && rec.status === 'done') || offlineId) return 'Hors ligne';
    return video.getAttribute('src') ? 'kDrive (relais du service worker)' : 'Aucune';
  }

  function openInfo() {
    if (!current) return;
    const entry = current;
    const item = entry.item;
    const duration = Number.isFinite(video.duration) && video.duration > 0 ? video.duration : 0;
    const size = item.size || (ctx.dm.get(entry.id) || {}).size || 0;
    const kbps = duration && size ? (size * 8) / duration / 1000 : 0;
    const bitrate = !kbps ? '—'
      : kbps >= 1000 ? (kbps / 1000).toLocaleString('fr-FR', { maximumFractionDigits: 1 }) + ' Mb/s'
        : Math.round(kbps) + ' kb/s';
    const res = video.videoWidth && video.videoHeight ? video.videoWidth + ' × ' + video.videoHeight : '—';
    const ext = extOf(item.name).toUpperCase() || '—';
    const tracks = video.querySelectorAll('track').length;
    let path = '';
    try { path = apiPath(item.rel); } catch (_) { path = '/' + item.rel; }
    const row = (label, value) => h('div', { class: 'row' },
      h('span', { class: 'row-body' }, h('span', { class: 'row-title' }, label)),
      h('span', { class: 'row-value info-value' }, value));
    openSheet('Infos', [
      h('div', { class: 'list info-list' },
        row('Résolution', res),
        row('Durée', duration ? fmtDuration(duration) : '—'),
        row('Taille', size ? fmtBytes(size) : '—'),
        row('Débit moyen estimé', bitrate),
        row('Format', ext + (video.canPlayType && mimeFor(item.name) !== 'application/octet-stream' ? ' (' + mimeFor(item.name) + ')' : '')),
        row('Source de lecture', sourceLabel(entry)),
        row('Sous-titres', String(tracks)),
        row('Chemin sur kDrive', path)),
    ]);
  }

  // Boutons A-B et Infos dans la barre de commandes.
  abButton = h('button', { class: 'pc-btn pc-ab', type: 'button', onclick: pressLoop }, 'A-B');
  const hint = controls.querySelector('.pc-hint');
  for (const group of [
    h('div', { class: 'pc-group' }, abButton),
    h('div', { class: 'pc-group' }, h('button', { class: 'pc-btn pc-info', type: 'button', 'aria-label': 'Informations sur la vidéo', onclick: openInfo }, icon('info'), h('span', null, 'Infos'))),
  ]) controls.insertBefore(group, hint);
  syncLoopButton();

  Promise.all([loadProgress(ctx.settings, null), loadMetadata()]).then(() => { if (!ac.signal.aborted) { renderProgress(); renderMarks(); } }).catch(() => {});

  start().catch((err) => showNotice('alert', (err && err.message) || String(err)));

  /** Attend le service worker s'il peut encore prendre la main ; false s'il est indisponible. */
  async function ensureWorker() {
    if (!swPossible) { viaWorker = false; return false; }
    if (navigator.serviceWorker.controller) { viaWorker = true; return true; }
    try {
      await ctx.swReady();
      viaWorker = true;
      return true;
    } catch (_) {
      // Sans service worker : seule une copie de l'appareil (Blob) se lit.
      viaWorker = false;
      return false;
    }
  }

  /** Source servie par le service worker : on l'attend, sinon solution sans lui. */
  async function workerSource(entry, src, opts) {
    const my = token;
    if (swPossible && navigator.serviceWorker.controller) { // déjà actif : source posée tout de suite (geste conservé)
      viaWorker = true;
      setSource(entry, src, opts);
      return;
    }
    if (await ensureWorker()) {
      if (my === token) setSource(entry, src, opts);
      return;
    }
    if (my !== token) return;
    directSource(entry).then((alt) => {
      if (my === token) setSource(entry, alt, opts);
    }, (err) => { if (my === token) noSource(err.message || String(err)); });
  }

  async function start() {
    const autoplay = ctx.prefs.autoplay !== false; // Réglages › Lecture › Lancer la lecture à l'ouverture
    if (offlineId) {
      await ensureWorker();
      if (ac.signal.aborted) return;
      const rec = ctx.dm.get(offlineId);
      if (!rec || rec.status !== 'done') throw new Error('Cette vidéo n’est plus disponible hors ligne.');
      const item = itemFromRecord(rec);
      load({ item, id: rec.id, profile: rec.profile, src: offlineUrl(rec), siblings: [], thumb: { key: thumbKey(rec.id, rec), item, source: item } }, { autoplay });
      return;
    }
    let entry = await cachedListing(ctx.settings, folderRel);
    if (!entry || !entry.items.some((i) => i.rel === rel)) {
      try {
        entry = await fetchListing(ctx.settings, folderRel, ac.signal);
      } catch (err) {
        if (err.name === 'AbortError') return; // sinon (hors ligne) : on lit sans la liste du dossier
      }
    }
    if (ac.signal.aborted) return;
    load(entryFor(rel, entry ? entry.items : []), { autoplay });
  }

  function entryFor(itemRel, siblings) {
    const id = fileId(ctx.settings, itemRel);
    const rec = ctx.dm.get(id);
    const item = siblings.find((i) => i.rel === itemRel)
      || (rec ? itemFromRecord(rec) : { rel: itemRel, name: nameOf(itemRel), size: 0, mtime: 0, isDir: false, kind: 'video' });
    const art = findArtwork(artworkIndex(siblings), item);
    return {
      item, id, siblings,
      profile: profileKey(ctx.settings),
      src: streamUrl(item), // service worker : copie de l'appareil, sinon relais vers kDrive
      thumb: { key: thumbKey(id, item), item, source: art || item }, // vignette (celle de l'affiche s'il y en a une)
    };
  }

  function load(entry, { autoplay = false } = {}) {
    const my = ++token;
    resetVideo(); // enregistre la position de la vidéo quittée sous son propre nom, avant de changer de vidéo
    current = entry;
    const { item } = entry;
    title.textContent = item.name;
    resumeApplied = false;
    lastSaved = 0;
    renderMeta(entry);
    notices.replaceChildren();
    lastTime = 0;
    showPoster(entry, my);
    const rec = ctx.dm.get(entry.id);
    const local = !!(rec && rec.status === 'done');
    // Copie sur l'appareil, sinon kDrive : dans les deux cas par le service worker (appel synchrone
    // quand il est actif : iOS conserve le geste de l'utilisateur).
    if (local || offlineId || connected()) {
      noteSource(true, local || offlineId ? 'copie de l’appareil' : 'relais kDrive');
      workerSource(entry, entry.src, { play: autoplay });
    } else {
      noSource(navigator.onLine === false ? 'Hors ligne : cette vidéo n’est pas téléchargée sur l’appareil.' : 'Connectez-vous à kDrive pour lire cette vidéo.');
    }

    if (!ctx.canPlay(mimeFor(item.name))) {
      showNotice('alert', `Le format ${extOf(item.name).toUpperCase()} n’est probablement pas lisible par ce navigateur. Safari lit le MP4, le M4V et le MOV (H.264 ou HEVC).`);
    }
    if (local) showNotice('info', 'Lecture depuis l’appareil : aucune connexion nécessaire.');
    renderActions(entry);
    renderProgress();
    renderEpisodes();
    updateMediaSession();
    attachSubtitles(entry, my);
  }

  /** Vignette en affiche : celle de l'appareil, sinon fabriquée. */
  function showPoster(entry, my) {
    const apply = (url) => {
      if (my !== token || !url || video.getAttribute('poster')) return;
      video.poster = url;
      entry.posterUrl = url;
      updateMediaSession();
    };
    storedThumb(entry.thumb.key).then((url) => {
      if (url) apply(url);
      else if (ctx.prefs.thumbs && !offlineId) requestThumb(entry.thumb, { skipStored: true }).then(apply, () => {});
    });
  }

  /** Sans service worker : seule une copie de l'appareil se lit (Blob) ; kDrive exige le relais. */
  async function directSource(entry) {
    const rec = ctx.dm.get(entry.id);
    if (rec && rec.status === 'done') {
      const url = URL.createObjectURL(await ctx.dm.fileBlob(rec.id));
      blobUrls.push(url);
      return url;
    }
    if (offlineId) throw new Error('Cette vidéo n’est plus disponible hors ligne.');
    throw new Error('Lecture impossible : le service worker n’est pas actif. Rechargez la page (hors navigation privée).');
  }

  /** Aucune source : message, avec « Se reconnecter » (connexion refusée) ou « Réessayer ». */
  function noSource(message) {
    const action = !connected() && navigator.onLine !== false
      ? h('button', { class: 'chip-btn', type: 'button', onclick: () => startLogin(location.hash || '#/browse/') }, 'Se connecter')
      : h('button', {
        class: 'chip-btn', type: 'button',
        onclick: () => {
          if (!current) return;
          current.recovery = null;
          load(current, { autoplay: true });
        },
      }, 'Réessayer');
    showNotice('alert', message, action);
  }

  /** Branche une source. `at` : position à rétablir, `play` : relancer la lecture. */
  function setSource(entry, src, { at = 0, play = false } = {}) {
    const my = token;
    dropPendingSeek();
    video.src = src;
    if (at > 0) {
      pendingSeek = () => {
        pendingSeek = null;
        if (my === token) { try { video.currentTime = at; } catch (_) { /* position refusée */ } }
      };
      video.addEventListener('loadedmetadata', pendingSeek, { once: true, signal: ac.signal });
    }
    if (play) video.play().catch(() => {});
    renderMeta(entry);
  }

  function dropPendingSeek() {
    if (pendingSeek) video.removeEventListener('loadedmetadata', pendingSeek);
    pendingSeek = null;
  }

  function renderMeta(entry) {
    const { item } = entry;
    meta.textContent = [extOf(item.name).toUpperCase(), item.size ? fmtBytes(item.size) : '', item.mtime ? fmtDate(item.mtime) : ''].filter(Boolean).join(' · ');
  }

  /** Une requête d'un octet : 'ok', 'refused' (refusé, introuvable…) ou 'network'. */
  async function probe(url) {
    try {
      const res = await fetch(url, { headers: { Range: 'bytes=0-0' }, cache: 'no-store' });
      if (res.body) res.body.cancel().catch(() => {});
      return res.ok ? 'ok' : res.status;
    } catch (_) {
      return 'network';
    }
  }

  const unsupported = (entry) => `Lecture impossible : le format ou le codec de ce fichier (${extOf(entry.item.name).toUpperCase()}) n’est pas pris en charge par ce navigateur.`;

  function resetVideo() {
    saveNow();
    clearLoop();
    dropPendingSeek();
    video.pause();
    for (const track of Array.from(video.querySelectorAll('track'))) track.remove();
    blobUrls.forEach((u) => URL.revokeObjectURL(u));
    blobUrls = [];
    video.removeAttribute('src');
    video.removeAttribute('poster');
    try { video.load(); } catch (_) { /* rien à annuler */ }
  }

  function renderActions(entry) {
    if (offlineId) {
      actions.replaceChildren(h('button', {
        class: 'btn danger', type: 'button',
        onclick: async () => {
          if (!confirm(`Supprimer « ${entry.item.name} » de cet appareil ?`)) return;
          await ctx.dm.remove(entry.id);
          ctx.back('#/downloads');
        },
      }, icon('trash'), 'Supprimer de l’appareil'));
      renderMarks();
      return;
    }
    actions.replaceChildren(downloadButton(ctx, entry.item, {
      big: true,
      extras: () => ({ thumb: entry.thumb, subs: findSubtitles(entry.siblings, entry.item) }),
    }));
    renderMarks();
  }

  /** Favori, étiquettes, « Vu » et remise à zéro de la progression. */
  function renderMarks() {
    if (!current) return;
    const old = actions.querySelector('.mark-actions');
    if (old) old.remove();
    const entry = current;
    const item = { rel: entry.item.rel, fileid: entry.item.fileid };
    const meta = getMeta(ctx.settings, item);
    const rec = getProgress(ctx.settings, item);
    const watched = !!(rec && rec.watched);
    const star = h('button', {
      class: 'chip-btn mark-fav', type: 'button', 'aria-pressed': String(!!meta.fav),
      onclick: async () => { await toggleFavorite(ctx.settings, item); renderMarks(); },
    }, icon('star'), h('span', null, 'Favori'));
    const tags = h('button', {
      class: 'chip-btn', type: 'button',
      onclick: () => openTagsSheet(ctx, [item], { onDone: renderMarks }),
    }, icon('tag'), h('span', null, meta.tags.length ? meta.tags.join(', ') : 'Étiquettes'));
    const seen = h('button', {
      class: 'chip-btn', type: 'button', 'aria-pressed': String(watched),
      onclick: async () => { await setWatched(ctx.settings, item, !watched); renderMarks(); renderProgress(); },
    }, icon('check'), h('span', null, 'Déjà vue'));
    const buttons = [star, tags, seen];
    if (rec && !watched && rec.position > 0) {
      buttons.push(h('button', {
        class: 'chip-btn', type: 'button',
        onclick: async () => {
          await setWatched(ctx.settings, item, false);
          try { video.currentTime = 0; } catch (_) { /* ignoré */ }
          renderMarks();
          renderProgress();
        },
      }, icon('refresh'), h('span', null, 'Recommencer')));
    }
    actions.append(h('div', { class: 'mark-actions' }, buttons));
  }

  function neighbours() {
    if (!current || !current.siblings.length) return {};
    const videos = sortItems(current.siblings.filter((i) => i.kind === 'video'), ctx.prefs.sort); // même ordre que la liste du dossier
    const i = videos.findIndex((v) => v.rel === current.item.rel);
    if (i < 0) return {};
    return { prev: videos[i - 1] || null, next: videos[i + 1] || null };
  }

  function renderEpisodes() {
    const { prev, next } = neighbours();
    if (!prev && !next) {
      episodes.replaceChildren();
      return;
    }
    const row = (kind, label, item) => h('button', { class: 'row', type: 'button', onclick: () => go(item, true) },
      h('span', { class: 'row-icon' }, icon(kind)),
      h('span', { class: 'row-body' }, h('span', { class: 'row-sub' }, label), h('span', { class: 'row-title' }, item.name)),
      icon('chevron', 'row-chevron'));
    episodes.replaceChildren(h('div', { class: 'list' },
      next ? row('next', 'Suivant', next) : null,
      prev ? row('prev', 'Précédent', prev) : null));
  }

  function go(item, autoplay) {
    history.replaceState(history.state, '', '#/play/' + item.rel);
    load(entryFor(item.rel, current.siblings), { autoplay });
  }

  function onEnded() {
    const { next } = neighbours();
    if (next && ctx.prefs.autoNext) {
      toast('Épisode suivant : ' + next.name);
      go(next, true);
    }
  }

  async function onError() {
    if (!current || !video.error || !video.getAttribute('src')) return;
    const my = token;
    const entry = current;
    const code = video.error.code;
    const src = video.currentSrc || entry.src;
    if (src.startsWith('blob:')) {
      showNotice('alert', code === 4 ? unsupported(entry) : 'La copie locale de cette vidéo est illisible : supprimez-la puis téléchargez-la à nouveau.');
      return;
    }
    const answer = await probe(src);
    if (my !== token) return;
    // Coupure passagère (réseau, kDrive momentanément indisponible) en cours de lecture : on reprend
    // à la même position, deux fois au plus par incident.
    const prev = entry.recovery && Date.now() - entry.recovery.t < 20000 ? entry.recovery : null;
    const tries = prev ? prev.tries : 0;
    if (code !== 4 && (answer === 'ok' || answer === 'network' || answer >= 500) && tries < 2 && navigator.onLine !== false) {
      const at = prev ? prev.at : lastTime;
      const play = prev ? prev.play : wantPlay;
      entry.recovery = { at, play, tries: tries + 1, t: Date.now() };
      noteSource(false, 'lecture interrompue : nouvel essai');
      setTimeout(() => { if (my === token && current === entry) setSource(entry, entry.src, { at, play }); }, 800 * (tries + 1));
      return;
    }
    let message = '';
    if (answer === 401 || answer === 403) message = 'Accès refusé par kDrive : vérifiez le mot de passe d’application dans Réglages.';
    else if (answer === 404) message = 'Fichier introuvable sur kDrive (renommé, déplacé ou supprimé ?).';
    else if (answer >= 500) message = `kDrive a renvoyé une erreur (HTTP ${answer}). Réessayez dans un moment.`;
    else if (answer === 'network') message = 'kDrive injoignable : vérifiez votre connexion.';
    if (!message) {
      message = code === 4 ? unsupported(entry) : 'La lecture a été interrompue (erreur réseau ou fichier endommagé).';
    }
    noteSource(false, message);
    noSource(message);
  }

  async function attachSubtitles(entry, my) {
    let subs = [];
    const rec = ctx.dm.get(entry.id);
    if (rec && rec.status === 'done') {
      try { subs = (await db.get('kv', 'subs|' + rec.id)) || []; } catch (_) { subs = []; }
    }
    if (!subs.length && entry.siblings.length) {
      const found = findSubtitles(entry.siblings, entry.item);
      subs = (await Promise.all(found.map(async (s) => {
        try {
          return { label: s.label, lang: s.lang, vtt: await fetchVtt(ctx.settings, s) };
        } catch (_) {
          return null;
        }
      }))).filter(Boolean);
    }
    if (my !== token || ac.signal.aborted || !subs.length) return;
    for (const s of subs) {
      const url = URL.createObjectURL(new Blob([s.vtt], { type: 'text/vtt' }));
      blobUrls.push(url);
      const track = document.createElement('track');
      track.kind = 'subtitles';
      track.label = s.label;
      track.srclang = s.lang || 'und';
      track.src = url;
      video.append(track);
    }
    meta.append(h('span', { class: 'meta-subs', title: 'Choisissez-les dans les commandes du lecteur' },
      icon('subtitles'), subs.map((s) => s.label).join(', ')));
  }

  function showNotice(kind, message, action = null) {
    if (Array.from(notices.children).some((n) => n.querySelector('.banner-text').textContent === message)) return;
    notices.append(banner(kind === 'alert' ? 'warn' : 'info', kind === 'alert' ? 'alert' : 'device', message, action));
  }

  function updateMediaSession() {
    if (!('mediaSession' in navigator) || !current) return;
    const session = navigator.mediaSession;
    try {
      const artwork = current.posterUrl
        ? [{ src: current.posterUrl, type: 'image/jpeg' }]
        : [{ src: new URL('icons/app-3.0.3-512.png', document.baseURI).href, sizes: '512x512', type: 'image/png' }];
      session.metadata = new MediaMetadata({
        title: current.item.name,
        artist: nameOf(parentOf(current.item.rel)) || 'DAVidéo',
        album: 'DAVidéo',
        artwork,
      });
    } catch (_) { /* MediaMetadata indisponible */ }
    const { prev, next } = neighbours();
    const set = (action, fn) => { try { session.setActionHandler(action, fn); } catch (_) { /* action non gérée */ } };
    set('previoustrack', prev ? () => go(prev, true) : null);
    set('nexttrack', next ? () => go(next, true) : null);
    set('seekbackward', (d) => { video.currentTime = Math.max(0, video.currentTime - ((d && d.seekOffset) || 10)); });
    set('seekforward', (d) => { video.currentTime = Math.min(video.duration || Infinity, video.currentTime + ((d && d.seekOffset) || 10)); });
  }

  return () => {
    ac.abort();
    token += 1;
    resetVideo();
    video.remove();
    if ('mediaSession' in navigator) {
      try {
        navigator.mediaSession.metadata = null;
        for (const action of ['previoustrack', 'nexttrack', 'seekbackward', 'seekforward']) navigator.mediaSession.setActionHandler(action, null);
      } catch (_) { /* ignoré */ }
    }
  };
}
