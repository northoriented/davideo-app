/* DAVidéo 2.1 — commandes du lecteur : vitesse, sauts, image dans l'image, plein écran, clavier. */

export const SPEEDS = [0.5, 0.75, 1, 1.25, 1.5, 1.75, 2];

/** Vitesse autorisée la plus proche (1 si la valeur est invalide). */
export function normalizeSpeed(value) {
  const n = Number(value);
  if (!Number.isFinite(n)) return 1;
  return SPEEDS.reduce((best, r) => (Math.abs(r - n) < Math.abs(best - n) ? r : best), 1);
}

export const fmtSpeedLabel = (rate) => String(rate).replace('.', ',') + '×';

export function skipBy(video, seconds) {
  if (!video.getAttribute('src')) return;
  const duration = Number.isFinite(video.duration) ? video.duration : Infinity;
  try {
    video.currentTime = Math.min(duration, Math.max(0, video.currentTime + seconds));
  } catch (_) { /* position refusée */ }
}

export function togglePlay(video) {
  if (!video.getAttribute('src')) return;
  if (video.paused || video.ended) video.play().catch(() => {});
  else video.pause();
}

export function changeVolume(video, delta) {
  try {
    video.volume = Math.min(1, Math.max(0, Math.round((video.volume + delta) * 10) / 10));
    if (delta > 0) video.muted = false;
  } catch (_) { /* volume géré par le système (iPhone) */ }
}

export function toggleMute(video) { video.muted = !video.muted; }

export function toggleFullscreen(video, stage) {
  const doc = document;
  try {
    if (doc.fullscreenElement || doc.webkitFullscreenElement) {
      (doc.exitFullscreen || doc.webkitExitFullscreen).call(doc);
      return;
    }
    if (typeof video.webkitEnterFullscreen === 'function' && !doc.fullscreenEnabled && !doc.webkitFullscreenEnabled) {
      video.webkitEnterFullscreen(); // iPhone : plein écran natif
      return;
    }
    const target = stage || video;
    const request = target.requestFullscreen || target.webkitRequestFullscreen;
    if (request) {
      const result = request.call(target);
      if (result && result.catch) result.catch(() => { if (video.webkitEnterFullscreen) video.webkitEnterFullscreen(); });
    } else if (video.webkitEnterFullscreen) {
      video.webkitEnterFullscreen();
    }
  } catch (_) {
    try { if (video.webkitEnterFullscreen) video.webkitEnterFullscreen(); } catch (__) { /* indisponible */ }
  }
}

export function pipSupported(video) {
  if (document.pictureInPictureEnabled && typeof video.requestPictureInPicture === 'function') return true;
  return typeof video.webkitSupportsPresentationMode === 'function' && typeof video.webkitSetPresentationMode === 'function'
    && video.webkitSupportsPresentationMode('picture-in-picture');
}

export function pipActive(video) {
  return document.pictureInPictureElement === video || video.webkitPresentationMode === 'picture-in-picture';
}

export async function togglePip(video) {
  if (typeof video.webkitSetPresentationMode === 'function' && typeof video.webkitSupportsPresentationMode === 'function'
    && video.webkitSupportsPresentationMode('picture-in-picture')) {
    video.webkitSetPresentationMode(pipActive(video) ? 'inline' : 'picture-in-picture');
    return;
  }
  if (document.pictureInPictureElement === video) await document.exitPictureInPicture();
  else if (video.requestPictureInPicture) await video.requestPictureInPicture();
}

/** Saisie en cours : les raccourcis ne doivent pas s'appliquer. */
export function isTypingTarget(target) {
  if (!target || !(target instanceof Element)) return false;
  if (target.isContentEditable) return true;
  return !!target.closest('input, textarea, select, [contenteditable=""], [contenteditable="true"]');
}
