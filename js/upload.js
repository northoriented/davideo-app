/*
 * DAVidéo 3.0.2 — envoi de fichiers vers kDrive : menu « + » d'un dossier › « Envoyer des
 * fichiers », ou glisser-déposer (Mac, iPad). Les fichiers partent tels quels, sans conversion ni
 * perte de qualité, un à la fois, avec la progression, un bouton « Arrêter » et l'écran gardé
 * allumé. Rien n'est écrasé : un nom déjà pris devient « Nom (2).ext » (voir uploadFile, drive.js) ;
 * un fichier déjà présent sous le même nom et avec la même taille n'est pas renvoyé.
 *
 * Sur iPhone, l'envoi s'arrête si l'app passe en arrière-plan (iOS suspend alors la page) : la
 * feuille le dit, et « Reprendre » relance les fichiers restants.
 */

import { h, icon, toast, plural, fmtBytes, fmtSpeed, fmtEta } from './ui.js';
import { openSheet } from './sheets.js';
import { uploadFile, cleanupUploads, quota, connected } from './drive.js';

const { nameOf } = self.DAV;
const ua = navigator.userAgent;
const ios = /iP(hone|ad|od)/.test(ua) || (/Macintosh/.test(ua) && navigator.maxTouchPoints > 1);
const folderLabel = (rel) => (rel ? nameOf(rel) : 'Bibliothèque');
const NFC = (s) => String(s).normalize('NFC');

let busy = false; // un seul envoi à la fois

/**
 * Nom enregistré sur kDrive : NFC (les noms venus d'un Mac sont décomposés), sans les caractères
 * refusés dans les noms de dossier (/ \ : * ? " < > |), ni caractères de contrôle, 200 caractères au plus.
 */
export function uploadName(name) {
  let clean = NFC(name || '').replace(/[\\/:*?"<>|]/g, '_').replace(/[\u0000-\u001f\u007f]/g, '').trim();
  if (!clean || clean === '.' || clean === '..') return 'Fichier';
  if (clean.length > 200) {
    const dot = clean.lastIndexOf('.');
    const ext = dot > 0 && clean.length - dot <= 12 ? clean.slice(dot) : '';
    clean = clean.slice(0, 200 - ext.length).trim() + ext;
  }
  return clean;
}

/* ----------------------------------------------------------- écran allumé */

let wakeLock = null;
async function keepAwake(on) {
  try {
    if (!on) {
      if (wakeLock) await wakeLock.release();
      wakeLock = null;
      return;
    }
    if (!wakeLock && 'wakeLock' in navigator && document.visibilityState === 'visible') {
      wakeLock = await navigator.wakeLock.request('screen');
      wakeLock.addEventListener('release', () => { wakeLock = null; });
    }
  } catch (_) {
    wakeLock = null; // refusé (économie d'énergie…) : sans conséquence
  }
}
let wentHidden = false; // l'app est passée en arrière-plan pendant l'envoi en cours
document.addEventListener('visibilitychange', () => {
  if (!busy) return;
  if (document.visibilityState === 'hidden') wentHidden = true;
  else keepAwake(true);
});
const onBeforeUnload = (e) => { e.preventDefault(); e.returnValue = ''; };

/* ------------------------------------------------------------- feuilles */

function available(ctx) {
  if (busy) { toast('Un envoi est déjà en cours.'); return false; }
  if (document.querySelector('.sheet-backdrop')) return false;
  if (!connected() || navigator.onLine === false) { toast('Connectez-vous à kDrive pour envoyer des fichiers.'); return false; }
  return true;
}

/**
 * Feuille « Envoyer des fichiers » dans le dossier rel : conseils, puis choix des fichiers.
 * getItems() : éléments listés du dossier ; onUploaded() : après chaque fichier arrivé.
 */
export function openUpload(ctx, rel, opts = {}) {
  if (!available(ctx)) return;
  const input = h('input', { type: 'file', multiple: true, tabindex: '-1', 'aria-hidden': 'true', class: 'file-picker' });
  const content = h('div', { class: 'upload' });
  const close = openSheet('Envoyer des fichiers', content, { small: true });
  // (replaceChildren écrirait « null » : les éléments absents sont retirés de la liste.)
  content.replaceChildren(...[
    h('p', { class: 'help' }, `Vers « ${folderLabel(rel)} ». Les fichiers partent tels quels, sans conversion ni perte de qualité, et rien n’est écrasé.`),
    ios ? h('p', { class: 'help' }, 'Pour envoyer une vidéo sans aucune perte, choisissez-la avec « Choisir le fichier » (app Fichiers) : depuis la Photothèque, iOS peut la compresser avant de la confier à l’app.') : null,
    h('button', { class: 'btn wide primary', type: 'button', onclick: () => input.click() }, icon('upload'), 'Choisir des fichiers'),
    input].filter(Boolean));
  input.addEventListener('change', () => {
    const files = Array.from(input.files || []);
    if (files.length) runUploads(ctx, rel, files, { ...opts, content, close });
  });
}

/** Fichiers déposés sur un dossier (glisser-déposer). */
export function uploadDropped(ctx, rel, files, opts = {}) {
  if (!files.length || !available(ctx)) return;
  const content = h('div', { class: 'upload' });
  const close = openSheet('Envoyer des fichiers', content, { small: true });
  runUploads(ctx, rel, files, { ...opts, content, close });
}

/** Fichiers d'un glisser-déposer, sans les dossiers (comptés à part). */
export function droppedFiles(dataTransfer) {
  const files = [];
  let folders = 0;
  const items = Array.from(dataTransfer.items || []);
  if (items.length) {
    for (const item of items) {
      if (item.kind !== 'file') continue;
      const entry = item.webkitGetAsEntry ? item.webkitGetAsEntry() : null;
      if (entry && entry.isDirectory) { folders += 1; continue; }
      const file = item.getAsFile();
      if (file) files.push(file);
    }
  } else {
    files.push(...Array.from(dataTransfer.files || []));
  }
  return { files, folders };
}

/* -------------------------------------------------------------- envoi */

const STATE_TEXT = { wait: 'En attente', send: 'Envoi…', done: 'Envoyé', skip: 'Ignoré', fail: 'Échec', stop: 'Arrêté' };

async function runUploads(ctx, rel, files, { content, close, getItems = () => [], onUploaded = () => {} }) {
  busy = true;
  wentHidden = false;
  const jobs = files.map((file) => ({ file, name: uploadName(file.name), state: 'wait', loaded: 0, note: '' }));
  const total = jobs.reduce((sum, j) => sum + (j.file.size || 0), 0);
  const ac = new AbortController();
  let stopRequested = false;

  const intro = h('p', { class: 'help' }, `Vers « ${folderLabel(rel)} ». Gardez DAVidéo ouverte au premier plan pendant l’envoi${ios ? ' : iOS l’arrête si l’app passe en arrière-plan (l’écran reste allumé)' : ''}.`);
  const summary = h('p', { class: 'upload-summary', 'aria-live': 'polite' });
  const bar = h('i');
  const list = h('div', { class: 'list upload-list' });
  const stopButton = h('button', { class: 'btn wide upload-stop', type: 'button', onclick: () => stop() }, 'Arrêter');
  const after = h('div', { class: 'upload-after' });
  content.replaceChildren(intro, summary, h('span', { class: 'meter' }, bar), list, stopButton, after);

  const rows = jobs.map((job) => {
    const sub = h('span', { class: 'row-sub' });
    const fill = h('i');
    const meter = h('span', { class: 'meter thin' }, fill);
    const row = h('div', { class: 'row upload-row' },
      h('span', { class: 'row-icon' }, icon('upload')),
      h('span', { class: 'row-body' }, h('span', { class: 'row-title' }, job.name), sub, meter));
    return { job, row, sub, fill, meter };
  });
  list.replaceChildren(...rows.map((r) => r.row));
  const paint = (r) => {
    const { job } = r;
    const size = fmtBytes(job.file.size || 0);
    const pct = job.file.size ? Math.min(100, Math.round((100 * job.loaded) / job.file.size)) : (job.state === 'done' ? 100 : 0);
    // 100 % : tout est parti de l'appareil, kDrive termine l'enregistrement.
    const sending = pct >= 100 ? '100 % · finalisation sur kDrive…' : `${pct} %`;
    r.sub.textContent = [size, job.state === 'send' ? sending : STATE_TEXT[job.state], job.note].filter(Boolean).join(' · ');
    r.sub.classList.toggle('bad', job.state === 'fail');
    r.fill.style.width = (job.state === 'done' ? 100 : pct) + '%';
    r.meter.classList.toggle('bad', job.state === 'fail');
    r.meter.hidden = job.state === 'skip' || (job.state === 'wait' && !job.loaded);
    r.row.dataset.state = job.state;
  };
  rows.forEach(paint);

  // Progression d'ensemble : octets envoyés, débit sur les dernières secondes, temps restant.
  const samples = [];
  let lastPaint = 0;
  let paintTimer = 0;
  const sentBytes = () => jobs.reduce((sum, j) => sum + (j.state === 'done' ? j.file.size || 0 : j.state === 'send' ? j.loaded : 0), 0);
  const toSend = () => jobs.reduce((sum, j) => sum + (j.state === 'skip' ? 0 : j.file.size || 0), 0);
  function tick(force = false) {
    const now = performance.now();
    if (!force && now - lastPaint < 250) {
      // Au plus 4 affichages par seconde, sans perdre le dernier état.
      if (!paintTimer) paintTimer = setTimeout(() => { paintTimer = 0; tick(true); }, 250 - (now - lastPaint));
      return;
    }
    clearTimeout(paintTimer);
    paintTimer = 0;
    lastPaint = now;
    const sent = sentBytes();
    samples.push([now, sent]);
    while (samples.length > 2 && now - samples[0][0] > 6000) samples.shift();
    const [t0, b0] = samples[0];
    const speed = now - t0 > 800 ? ((sent - b0) * 1000) / (now - t0) : 0;
    const all = toSend();
    const doneCount = jobs.filter((j) => j.state === 'done').length;
    const parts = [`${doneCount} / ${jobs.length - jobs.filter((j) => j.state === 'skip').length}`, `${fmtBytes(sent)} sur ${fmtBytes(all)}`];
    const eta = busy && speed > 0 ? fmtEta((all - sent) / speed) : '';
    if (busy && speed > 0) parts.push(fmtSpeed(speed));
    if (eta) parts.push('reste ' + eta);
    summary.textContent = parts.join(' · ');
    bar.style.width = (all ? Math.round((100 * sent) / all) : 100) + '%';
    for (const r of rows) if (r.job.state === 'send') paint(r);
  }

  function stop() {
    if (stopRequested) return;
    stopRequested = true;
    ac.abort();
    stopButton.disabled = true;
    stopButton.textContent = 'Arrêt…';
  }
  close.canClose = () => {
    if (!busy) return true;
    if (!confirm('Arrêter l’envoi en cours ?')) return false;
    stop();
    return true;
  };

  keepAwake(true);
  window.addEventListener('beforeunload', onBeforeUnload);
  const sent = []; // noms donnés pendant cet envoi (la liste du dossier peut être en retard)
  let fatal = '';
  try {
    summary.textContent = 'Préparation…';
    await cleanupUploads();
    const q = await quota();
    if (q && Number.isFinite(q.available) && total > q.available) {
      for (const r of rows) { r.job.state = 'fail'; paint(r); }
      fatal = `Pas assez de place sur kDrive : ${fmtBytes(total)} à envoyer, ${fmtBytes(q.available)} de libre.`;
    } else tick(true);
    for (const r of fatal ? [] : rows) {
      const { job } = r;
      if (stopRequested) { job.state = 'stop'; paint(r); continue; }
      const listed = (getItems() || []);
      if (job.name.startsWith('.')) {
        job.state = 'skip';
        job.note = 'fichier caché';
      } else if (listed.some((i) => !i.isDir && NFC(i.name) === job.name && i.size === job.file.size)) {
        job.state = 'skip';
        job.note = 'déjà sur kDrive (même nom, même taille)';
      }
      if (job.state === 'skip') { paint(r); tick(true); continue; }
      job.state = 'send';
      job.loaded = 0;
      job.note = '';
      wentHidden = document.visibilityState === 'hidden';
      paint(r);
      r.row.scrollIntoView({ block: 'nearest' });
      try {
        const res = await uploadFile(job.file, rel, job.name, {
          signal: ac.signal,
          taken: listed.map((i) => i.name).concat(sent),
          onProgress: (loaded) => { job.loaded = loaded; tick(); },
        });
        job.state = 'done';
        job.loaded = job.file.size || 0;
        sent.push(res.name);
        if (res.name !== job.name) job.note = `nom déjà pris : enregistré sous « ${res.name} »`;
        onUploaded(res);
      } catch (err) {
        if (err && err.name === 'AbortError') {
          job.state = 'stop';
        } else {
          job.state = 'fail';
          job.note = wentHidden && err && err.kind === 'network'
            ? 'interrompu : DAVidéo est passée en arrière-plan'
            : (err && err.message) || 'erreur inconnue';
          // Sans connexion, identifiants refusés ou kDrive plein : inutile d'essayer les suivants.
          if (err && (err.kind === 'auth' || err.kind === 'network' || err.kind === 'full')) stopRequested = true;
        }
      }
      paint(r);
      tick(true);
    }
  } catch (err) {
    fatal = (err && err.message) || 'Envoi interrompu.';
  } finally {
    busy = false;
    keepAwake(false);
    window.removeEventListener('beforeunload', onBeforeUnload);
  }

  const count = (state) => jobs.filter((j) => j.state === state).length;
  const done = count('done');
  const skipped = count('skip');
  const failed = count('fail');
  const stopped = count('stop');
  if (fatal) summary.textContent = fatal;
  else {
    summary.textContent = [
      plural(done, 'fichier envoyé', 'fichiers envoyés'),
      skipped ? plural(skipped, 'ignoré', 'ignorés') : '',
      failed ? plural(failed, 'échec', 'échecs') : '',
      stopped ? plural(stopped, 'arrêté', 'arrêtés') : '',
    ].filter(Boolean).join(', ') + '.';
  }
  bar.style.width = '100%';
  stopButton.hidden = true;
  const retry = jobs.filter((j) => j.state === 'fail' || j.state === 'stop').map((j) => j.file);
  after.replaceChildren(...[
    retry.length ? h('button', { class: 'btn wide', type: 'button', onclick: () => runUploads(ctx, rel, retry, { content, close, getItems, onUploaded }) }, icon('refresh'), retry.length > 1 ? 'Reprendre les fichiers restants' : 'Reprendre le fichier restant') : null,
    h('button', { class: 'btn wide primary', type: 'button', onclick: () => close() }, 'Fermer')].filter(Boolean));
  if (!content.isConnected) toast('Envoi vers kDrive : ' + summary.textContent, { duration: 6000 });
}
