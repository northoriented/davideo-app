/*
 * DAVidéo — gestionnaire de téléchargements.
 *
 * Chaque vidéo est stockée dans IndexedDB par blocs de CHUNK_SIZE octets. Le bloc et l'état
 * du téléchargement sont écrits dans la même transaction : après une coupure (réseau perdu,
 * application mise en arrière-plan par iOS, fermeture), le transfert reprend au dernier bloc
 * validé grâce à une requête Range. Un seul téléchargement actif à la fois, les autres en file.
 *
 * DAVidéo 3 : le fichier d'origine est lu sur le WebDAV du kDrive (requêtes Range, identification
 * enregistrée). Avant une reprise, kDrive confirme que le fichier n'a pas changé (taille et date).
 */

import { fetchVtt } from './subtitles.js';
import { fileMeta, connected, currentSession } from './drive.js';

const { db, CHUNK_SIZE, rootUrl, basicAuth, profileKey, fileId, parentOf, mimeFor, pickType } = self.DAV;

const STALL_TIMEOUT = 30000; // ms sans données reçues avant de relancer la connexion
const MAX_RETRIES = 8;
const PROGRESS_INTERVAL = 250;

class PermanentError extends Error {}

const isQuotaError = (err) => !!err && (err.name === 'QuotaExceededError' || err.code === 22 || /quota|space/i.test(err.message || ''));
const backoff = (attempt) => Math.min(60000, 2000 * 2 ** (attempt - 1));

/** Redemandé à chaque ajout tant qu'il n'est pas accordé : Safari réévalue selon l'usage. */
async function requestPersistentStorage() {
  if (!navigator.storage || !navigator.storage.persist) return;
  try {
    if (!(await navigator.storage.persisted())) await navigator.storage.persist();
  } catch (_) { /* non pris en charge */ }
}

export class DownloadManager extends EventTarget {
  /** @param {() => object|null} getSettings réglages courants */
  constructor(getSettings) {
    super();
    this.getSettings = getSettings;
    this.records = new Map();
    this.live = new Map(); // id → { bytes, speed } : progression pas encore validée en base
    this.active = null;    // { id, controller, reason, finished }
    this.timer = 0;
    this.wakeLock = null;
    this.wakeLockPending = false;
    this.storeBuffers = false; // repli si IndexedDB refuse les Blob
  }

  async init() {
    for (const rec of await db.getAll('downloads')) {
      if (rec.status === 'downloading') rec.status = 'queued'; // interrompu par la fermeture de l'app
      this.records.set(rec.id, rec);
    }
    window.addEventListener('online', () => this.pump());
    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState !== 'visible') return;
      // Retour au premier plan : iOS a pu couper la connexion, on relance sans attendre.
      for (const rec of this.records.values()) if (rec.status === 'queued') rec.retryAt = 0;
      if (this.active) this.acquireWakeLock();
      this.pump();
    });
    this.pump();
  }

  list() { return Array.from(this.records.values()); }
  get(id) { return this.records.get(id) || null; }
  activeCount() { return this.list().filter((r) => r.status === 'queued' || r.status === 'downloading').length; }

  /**
   * Met une vidéo en file d'attente.
   * @param extras { subs: [{ rel, name, fileid, label, lang }] }
   */
  async add(settings, item, extras = {}) {
    const id = fileId(settings, item.rel);
    let rec = this.records.get(id);
    if (rec && rec.status === 'done') return rec;
    if (!rec) {
      rec = {
        id,
        profile: profileKey(settings),
        rel: item.rel,
        fileid: item.fileid || null,
        hash: item.hash || '',
        name: item.name,
        folder: parentOf(item.rel),
        size: item.size || 0,
        mtime: item.mtime || 0,
        mime: mimeFor(item.name),
        thumbUrl: null,
        chunkSize: CHUNK_SIZE,
        bytes: 0,
        status: 'queued',
        retries: 0,
        retryAt: 0,
        error: null,
        createdAt: Date.now(),
        updatedAt: Date.now(),
        completedAt: 0,
      };
      this.records.set(id, rec);
    } else {
      Object.assign(rec, { status: 'queued', retries: 0, retryAt: 0, error: null });
    }
    await this.save(rec);
    requestPersistentStorage();
    if (extras.subs && extras.subs.length) this.storeSubtitles(id, extras.subs);
    this.pump();
    return rec;
  }

  pause(id) {
    const rec = this.records.get(id);
    if (!rec) return;
    if (this.active && this.active.id === id) {
      this.active.reason = 'pause';
      this.active.controller.abort();
    } else if (rec.status === 'queued' || rec.status === 'error') {
      rec.status = 'paused';
      this.save(rec).catch(() => {});
    }
  }

  resume(id) {
    const rec = this.records.get(id);
    if (!rec || rec.status === 'done' || rec.status === 'downloading') return;
    Object.assign(rec, { status: 'queued', retries: 0, retryAt: 0, error: null });
    this.save(rec).then(() => this.pump(), () => {});
  }

  async remove(id) {
    const active = this.active;
    if (active && active.id === id) {
      active.reason = 'remove';
      active.controller.abort();
      await active.finished;
    }
    this.records.delete(id);
    this.live.delete(id);
    await db.deleteDownload(id);
    this.emit('change', id);
    this.pump();
  }

  /**
   * Vidéo renommée ou déplacée (oldRel → newRel) : son téléchargement suit, avec ses blocs, ses
   * sous-titres enregistrés. Les blocs sont copiés et vérifiés sous le nouvel identifiant avant que
   * les anciens soient effacés : une coupure laisse au pire deux copies, jamais aucune.
   * Renvoie true si un téléchargement a été déplacé.
   */
  async rekeyDownload(settings, oldRel, newRel, newName) {
    if (!settings || oldRel === newRel) return false;
    const oldId = fileId(settings, oldRel);
    const newId = fileId(settings, newRel);
    const rec = this.records.get(oldId);
    if (!rec) return false;
    const wasActive = !!(this.active && this.active.id === oldId);
    if (wasActive) {
      this.active.reason = 'rekey';
      this.active.controller.abort();
      await this.active.finished;
    }
    const moved = {
      ...rec, id: newId, rel: newRel, name: newName || rec.name, folder: parentOf(newRel), updatedAt: Date.now(),
    };
    if (moved.status === 'downloading') moved.status = 'queued';
    try {
      // Un ancien téléchargement orphelin sous le nouveau nom (fichier supprimé puis remplacé) : remplacé.
      if (this.records.has(newId)) await this.remove(newId);
      else await db.deleteDownload(newId).catch(() => {});
      await db.copyChunks(oldId, newId);
      const subs = await db.get('kv', 'subs|' + oldId).catch(() => null);
      if (subs) await db.put('kv', subs, 'subs|' + newId);
      await db.put('downloads', { ...moved });
    } catch (err) {
      // échec : l'ancien téléchargement reste intact
      await db.deleteChunks(newId).catch(() => {});
      await db.del('downloads', newId).catch(() => {});
      await db.del('kv', 'subs|' + newId).catch(() => {});
      if (wasActive) this.pump();
      throw err;
    }
    this.records.delete(oldId);
    this.records.set(newId, moved);
    await db.deleteDownload(oldId).catch(() => {});
    this.emit('change', newId);
    if (wasActive || moved.status === 'queued') this.pump();
    return true;
  }

  /** Dossier renommé ou déplacé : tous les téléchargements qu'il contient suivent. */
  async rekeyFolder(settings, oldRel, newRel) {
    const profile = profileKey(settings);
    let n = 0;
    for (const rec of this.list()) {
      if (rec.profile !== profile || !rec.rel.startsWith(oldRel)) continue;
      const to = newRel + rec.rel.slice(oldRel.length);
      if (await this.rekeyDownload(settings, rec.rel, to, rec.name)) n += 1;
    }
    return n;
  }

  /* ------------------------------------------------------ file d'attente (2.3) */

  queueOrder(rec) { return rec.queueOrder != null ? rec.queueOrder : rec.createdAt; }

  /** Met en pause tout ce qui est en cours ou en attente. Renvoie le nombre d'éléments mis en pause. */
  async pauseAll() {
    let n = 0;
    for (const rec of this.list()) {
      if (rec.status === 'queued' || rec.status === 'downloading') { this.pause(rec.id); n += 1; }
    }
    const active = this.active;
    if (active) await active.finished;
    return n;
  }

  /** Reprend tous les téléchargements en pause ou en erreur. */
  resumeAll() {
    let n = 0;
    for (const rec of this.list()) {
      if (rec.status === 'paused' || rec.status === 'error') {
        Object.assign(rec, { status: 'queued', retries: 0, retryAt: 0, error: null });
        this.save(rec).catch(() => {});
        n += 1;
      }
    }
    this.pump();
    return n;
  }

  /** Place un élément en attente en tête de file (juste après celui en cours). */
  async moveToTop(id) {
    const rec = this.records.get(id);
    if (!rec || rec.status === 'done') return;
    const orders = this.list().filter((r) => r.status !== 'done').map((r) => this.queueOrder(r));
    rec.queueOrder = Math.min(...orders, Date.now()) - 1;
    await this.save(rec);
  }

  /** Avance un élément en attente d'une place dans la file. */
  async moveUp(id) {
    const rec = this.records.get(id);
    if (!rec || rec.status === 'done') return;
    const waiting = this.list().filter((r) => r.status !== 'done' && r.status !== 'downloading')
      .sort((a, b) => this.queueOrder(a) - this.queueOrder(b));
    const i = waiting.indexOf(rec);
    if (i <= 0) return;
    // réordonne toute la file d'attente avec des rangs réguliers, puis échange
    const order = waiting.slice();
    [order[i - 1], order[i]] = [order[i], order[i - 1]];
    const base = Math.min(...this.list().filter((r) => r.status === 'downloading').map((r) => this.queueOrder(r)), Date.now());
    for (const [k, r] of order.entries()) {
      r.queueOrder = base + 1 + k;
      await this.save(r);
    }
  }

  async removeAll() {
    for (const id of Array.from(this.records.keys())) await this.remove(id);
  }

  /** Fichier complet reconstitué (Blob composé des blocs). */
  async fileBlob(id) {
    const rec = this.records.get(id);
    if (!rec || rec.status !== 'done') return null;
    const parts = [];
    for (let i = 0; i * rec.chunkSize < rec.size; i++) {
      const chunk = await db.getChunk(id, i);
      if (!chunk) throw new Error('Bloc manquant n° ' + i);
      parts.push(chunk.data);
    }
    return new Blob(parts, { type: rec.mime });
  }

  /* ---------------------------------------------------------------- interne */

  emit(type, id) {
    this.dispatchEvent(new CustomEvent(type, { detail: { id, rec: this.records.get(id) || null } }));
  }

  async save(rec) {
    await db.put('downloads', { ...rec });
    this.emit('change', rec.id);
  }

  pump() {
    if (this.active) return;
    clearTimeout(this.timer);
    if (navigator.onLine === false || document.visibilityState === 'hidden') return;
    const now = Date.now();
    const queued = this.list().filter((r) => r.status === 'queued').sort((a, b) => this.queueOrder(a) - this.queueOrder(b));
    const next = queued.find((r) => !r.retryAt || r.retryAt <= now);
    if (!next) {
      if (queued.length) {
        const wait = Math.min(...queued.map((r) => r.retryAt)) - now;
        this.timer = setTimeout(() => this.pump(), Math.max(500, wait));
      } else {
        this.releaseWakeLock();
      }
      return;
    }
    const active = { id: next.id, controller: new AbortController(), reason: null, finished: null };
    this.active = active;
    active.finished = this.run(next, active).finally(() => {
      this.active = null;
      this.live.delete(next.id);
      this.pump();
    });
  }

  async run(rec, active) {
    try {
      Object.assign(rec, { status: 'downloading', error: null, retryAt: 0 });
      await this.save(rec);
      this.acquireWakeLock();
      const settings = this.getSettings();
      if (!settings || profileKey(settings) !== rec.profile) {
        throw new PermanentError('Téléchargement venu d’une autre bibliothèque : supprimez-le, puis téléchargez la vidéo à nouveau.');
      }
      await this.transfer(rec, settings, active);
      Object.assign(rec, { status: 'done', completedAt: Date.now(), retries: 0, error: null });
      await this.save(rec);
    } catch (err) {
      if (active.reason === 'remove') return;
      if (active.reason === 'pause' || active.reason === 'rekey') {
        rec.status = 'paused';
      } else if (err instanceof PermanentError || isQuotaError(err)) {
        rec.status = 'error';
        rec.error = isQuotaError(err) ? 'Espace de stockage insuffisant sur l’appareil.' : err.message;
      } else if (document.visibilityState === 'hidden' || navigator.onLine === false) {
        // App en arrière-plan ou réseau perdu : reprise automatique au retour, sans pénalité.
        Object.assign(rec, { status: 'queued', retryAt: 0, error: null });
      } else {
        rec.retries = (rec.retries || 0) + 1;
        const message = active.reason === 'stall' ? 'Connexion bloquée' : (err && err.message) || 'Erreur réseau';
        if (rec.retries > MAX_RETRIES) Object.assign(rec, { status: 'error', error: message });
        else Object.assign(rec, { status: 'queued', retryAt: Date.now() + backoff(rec.retries), error: message });
      }
      await this.save(rec).catch(() => {});
    }
  }

  /**
   * Avant une reprise : le fichier est-il toujours le même sur kDrive ? Sinon on recommence au début
   * (les blocs déjà reçus appartiennent à l'ancienne version).
   */
  async checkUnchanged(rec, signal) {
    if (!connected()) return; // vérification impossible : la taille finale reste contrôlée
    let meta;
    try {
      meta = await fileMeta({ rel: rec.rel }, { signal });
    } catch (err) {
      if (signal.aborted) throw err;
      if (err && err.kind === 'notfound') throw new PermanentError('Fichier introuvable sur kDrive (renommé, déplacé ou supprimé ?).');
      return; // kDrive injoignable : le transfert lui-même échouera ou réussira
    }
    const mtime = Date.parse(meta.modified) || 0;
    const changed = (meta.size && rec.size && meta.size !== rec.size) || (rec.mtime && mtime && Math.abs(mtime - rec.mtime) >= 1000);
    if (!changed) return;
    if (mtime) rec.mtime = mtime;
    await db.deleteChunks(rec.id);
    rec.bytes = 0;
    if (meta.size) rec.size = meta.size;
    await this.save(rec);
  }

  /** Réponse du fichier à partir de offset, lue sur le WebDAV du kDrive (identification enregistrée). */
  async open(rec, settings, offset, signal) {
    const range = offset > 0 ? { Range: 'bytes=' + offset + '-' } : {};
    const auth = basicAuth(settings);
    if (!auth || !settings.password || !connected()) {
      throw new PermanentError(currentSession()
        ? 'Reconnectez-vous à kDrive (Réglages) pour reprendre ce téléchargement.'
        : 'Connectez-vous à kDrive pour reprendre ce téléchargement.');
    }
    try {
      return await fetch(rootUrl(settings, document.baseURI) + rec.rel, {
        headers: { ...range, Authorization: auth }, signal, credentials: 'omit', cache: 'no-store',
      });
    } catch (err) {
      if (signal.aborted) throw err;
      throw new Error(navigator.onLine === false ? 'Hors ligne' : 'kDrive injoignable');
    }
  }

  async transfer(rec, settings, active) {
    const { signal } = active.controller;
    const size = rec.chunkSize;
    if (rec.bytes > 0) await this.checkUnchanged(rec, signal);
    let offset = Math.floor(rec.bytes / size) * size;
    if (rec.size && offset >= rec.size) return;

    let lastData = Date.now();
    const watchdog = setInterval(() => {
      if (!active.reason && Date.now() - lastData > STALL_TIMEOUT) {
        active.reason = 'stall';
        active.controller.abort();
      }
    }, 5000);

    try {
      const res = await this.open(rec, settings, offset, signal);
      lastData = Date.now();
      if (res.status === 416 && rec.size && offset >= rec.size) return;
      if (res.status === 401 || res.status === 403) throw new PermanentError(`Accès refusé par kDrive (${res.status}) : vérifiez le mot de passe d’application.`);
      if (res.status === 404) throw new PermanentError('Fichier introuvable sur kDrive.');
      if (!res.ok || !res.body) throw new Error('Erreur de kDrive (HTTP ' + res.status + ')');

      let total = 0;
      if (res.status === 206) {
        const m = /bytes\s+(\d+)-(\d+)\/(\d+)/i.exec(res.headers.get('Content-Range') || '');
        if (m && Number(m[1]) !== offset) throw new Error('Réponse partielle inattendue');
        if (m) total = Number(m[3]);
      } else {
        offset = 0; // 200 : fichier entier (Range ignoré par le serveur) → on réécrit depuis le début
        total = Number(res.headers.get('Content-Length')) || 0;
      }
      if (total && rec.size && total !== rec.size && offset > 0) {
        res.body.cancel().catch(() => {});
        await db.deleteChunks(rec.id);
        rec.bytes = 0;
        rec.size = total;
        throw new Error('Le fichier a changé sur kDrive : reprise depuis le début.');
      }
      if (total) rec.size = total;
      rec.mime = pickType(res.headers.get('Content-Type'), rec.name);

      const reader = res.body.getReader();
      const parts = [];
      let buffered = 0;
      let index = offset / size;
      const commit = async (length) => {
        const take = [];
        let need = length;
        while (need > 0) {
          const part = parts[0];
          if (part.byteLength <= need) {
            take.push(part);
            parts.shift();
            need -= part.byteLength;
          } else {
            take.push(part.subarray(0, need));
            parts[0] = part.subarray(need);
            need = 0;
          }
        }
        buffered -= length;
        await this.writeChunk(rec, index, take, index * size + length, active);
        index += 1;
      };

      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        lastData = Date.now();
        parts.push(value);
        buffered += value.byteLength;
        this.progress(rec, index * size + buffered);
        while (buffered >= size) await commit(size);
      }
      if (buffered > 0) await commit(buffered);
      if (rec.size && rec.bytes !== rec.size) throw new Error(`Transfert incomplet (${rec.bytes} / ${rec.size} octets)`);
      if (!rec.size) rec.size = rec.bytes;
    } finally {
      clearInterval(watchdog);
    }
  }

  async writeChunk(rec, index, parts, bytes, active) {
    if (active.reason) throw new DOMException('Interrompu', 'AbortError');
    let data = new Blob(parts);
    if (this.storeBuffers) data = await data.arrayBuffer();
    const snapshot = { ...rec, bytes, updatedAt: Date.now(), retries: 0 };
    try {
      await db.putChunk(snapshot, index, data);
    } catch (err) {
      if (isQuotaError(err) || this.storeBuffers) throw err;
      this.storeBuffers = true; // certains WebKit refusent les Blob dans IndexedDB
      await db.putChunk(snapshot, index, await data.arrayBuffer());
    }
    rec.bytes = bytes;
    rec.updatedAt = snapshot.updatedAt;
    rec.retries = 0;
  }

  progress(rec, bytes) {
    const now = Date.now();
    let live = this.live.get(rec.id);
    if (!live) {
      live = { bytes, speed: 0, mark: now, markBytes: bytes, emitted: 0 };
      this.live.set(rec.id, live);
    }
    live.bytes = bytes;
    const dt = now - live.mark;
    if (dt >= 1000) {
      const instant = ((bytes - live.markBytes) * 1000) / dt;
      live.speed = live.speed ? live.speed * 0.7 + instant * 0.3 : instant;
      live.mark = now;
      live.markBytes = bytes;
    }
    if (now - live.emitted >= PROGRESS_INTERVAL) {
      live.emitted = now;
      this.emit('progress', rec.id);
    }
  }

  async storeSubtitles(id, subs) {
    const settings = this.getSettings();
    const out = [];
    for (const sub of subs) {
      try {
        out.push({ label: sub.label, lang: sub.lang, vtt: await fetchVtt(settings, sub) });
      } catch (_) { /* sous-titre illisible : ignoré */ }
    }
    if (out.length && this.records.has(id)) await db.put('kv', out, 'subs|' + id).catch(() => {});
  }

  async acquireWakeLock() {
    if (this.wakeLock || this.wakeLockPending || !('wakeLock' in navigator) || document.visibilityState !== 'visible') return;
    this.wakeLockPending = true;
    try {
      const lock = await navigator.wakeLock.request('screen'); // l'écran reste allumé pendant le transfert
      lock.addEventListener('release', () => { if (this.wakeLock === lock) this.wakeLock = null; });
      this.wakeLock = lock;
      if (!this.active) this.releaseWakeLock();
    } catch (_) {
      /* refusé (mode économie d'énergie…) */
    } finally {
      this.wakeLockPending = false;
    }
  }

  releaseWakeLock() {
    const lock = this.wakeLock;
    this.wakeLock = null;
    if (lock) lock.release().catch(() => {});
  }
}
