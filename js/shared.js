/*
 * DAVidéo — code commun à la page et au service worker.
 *
 * Script « classique » (pas un module ES) : il est chargé par importScripts() dans le
 * service worker et par une balise <script> dans la page. Tout est exposé sur self.DAV.
 *
 * Vocabulaire :
 *  - rel     : chemin relatif à la racine de la bibliothèque (kDrive), encodé segment par segment
 *              (encodeURIComponent) ; les dossiers se terminent par « / ».
 *              Ex. "S%C3%A9ries/Ma%20S%C3%A9rie/" ou "Films/Mon%20film.mp4".
 *  - profil  : identifiant stable de la bibliothèque (cf. profileKey).
 *  - id      : identifiant d'un fichier = profil + "|" + rel (clé des téléchargements).
 */
(function (g) {
  'use strict';

  // DAVidéo 3 (kDrive) a sa propre base : elle peut cohabiter avec DAVidéo 2 (pCloud) sur le même site.
  const DB_NAME = 'davideo3';
  const DB_VERSION = 1;
  /** Taille d'un bloc stocké dans IndexedDB ; c'est aussi la granularité de reprise. */
  const CHUNK_SIZE = 4 * 1024 * 1024;
  /** Préfixe des URL virtuelles interceptées par le service worker. */
  const ROUTE = '__dav__/';

  const has = (obj, key) => Object.prototype.hasOwnProperty.call(obj, key);

  /* ------------------------------------------------------------------ types */

  const VIDEO_TYPES = {
    mp4: 'video/mp4', m4v: 'video/mp4', mov: 'video/quicktime', webm: 'video/webm',
    mkv: 'video/x-matroska', avi: 'video/x-msvideo', ts: 'video/mp2t', m2ts: 'video/mp2t',
    mts: 'video/mp2t', '3gp': 'video/3gpp', ogv: 'video/ogg', wmv: 'video/x-ms-wmv',
    flv: 'video/x-flv', mpg: 'video/mpeg', mpeg: 'video/mpeg',
  };
  const IMAGE_TYPES = {
    jpg: 'image/jpeg', jpeg: 'image/jpeg', tbn: 'image/jpeg', png: 'image/png',
    webp: 'image/webp', gif: 'image/gif',
  };
  const SUBTITLE_TYPES = { srt: 'application/x-subrip', vtt: 'text/vtt' };

  function extOf(name) {
    const m = /\.([^./]+)$/.exec(name || '');
    return m ? m[1].toLowerCase() : '';
  }

  /** Nom sans extension. */
  function stem(name) {
    const i = name.lastIndexOf('.');
    return i > 0 ? name.slice(0, i) : name;
  }

  function mimeFor(name) {
    const e = extOf(name);
    if (has(VIDEO_TYPES, e)) return VIDEO_TYPES[e];
    if (has(IMAGE_TYPES, e)) return IMAGE_TYPES[e];
    if (has(SUBTITLE_TYPES, e)) return SUBTITLE_TYPES[e];
    return 'application/octet-stream';
  }

  function kindOf(name, isDir) {
    if (isDir) return 'dir';
    const e = extOf(name);
    if (has(VIDEO_TYPES, e)) return 'video';
    if (has(IMAGE_TYPES, e)) return 'image';
    if (has(SUBTITLE_TYPES, e)) return 'subtitle';
    return 'file';
  }

  /**
   * Content-Type à transmettre au lecteur. Safari choisit son démultiplexeur d'après ce type :
   * on corrige les types génériques (application/octet-stream…) souvent renvoyés par les NAS.
   */
  function pickType(upstream, name) {
    const guess = mimeFor(name);
    const ct = String(upstream || '').trim();
    if (!ct || /^(application|binary)\/(octet-stream|x-download|force-download)\b/i.test(ct)) return guess;
    if (has(VIDEO_TYPES, extOf(name)) && !/^video\//i.test(ct)) return guess;
    return ct;
  }

  /* ----------------------------------------------------------------- chemins */

  function safeDecode(s) {
    try { return decodeURIComponent(s); } catch (_) { return s; }
  }

  /** Décodage pour l'affichage, avec repli Latin-1 pour les vieux serveurs. */
  function displayDecode(seg) {
    try { return decodeURIComponent(seg); } catch (_) {
      try { return unescape(seg); } catch (__) { return seg; }
    }
  }

  /** Forme canonique d'un segment de chemin (encodé, casse des %XX normalisée). */
  function canonSegment(seg) {
    try {
      return encodeURIComponent(decodeURIComponent(seg));
    } catch (_) {
      // %XX invalide en UTF-8 (nom Latin-1) : on garde les %XX et on encode le reste.
      return seg.replace(/%(?![0-9a-fA-F]{2})|[^%A-Za-z0-9\-_.!~*'()]/g, (c) => encodeURIComponent(c));
    }
  }

  /** Chemin saisi par l'utilisateur ("/Vidéos/Séries") → chemin encodé sans « / » initial ni final. */
  function encodePath(p) {
    return String(p || '').split('/').filter(Boolean).map(canonSegment).join('/');
  }

  function segments(rel) { return String(rel || '').split('/').filter(Boolean); }

  function nameOf(rel) {
    const s = segments(rel);
    return s.length ? displayDecode(s[s.length - 1]) : '';
  }

  function parentOf(rel) {
    const s = segments(rel);
    s.pop();
    return s.length ? s.join('/') + '/' : '';
  }

  /* --------------------------------------------------------- réglages / URL */

  /** URL absolue (terminée par « / ») de la racine de la bibliothèque sur le WebDAV du kDrive. */
  function rootUrl(s, base) {
    if (!s) return null;
    const u = new URL(s.url, base);
    u.username = '';
    u.password = '';
    u.search = '';
    u.hash = '';
    return u.href.endsWith('/') ? u.href : u.href + '/';
  }

  /**
   * Identifiant de la bibliothèque (préfixe des téléchargements, listes et vignettes enregistrés),
   * ex. « direct:https://123456.connect.kdrive.infomaniak.com/Vidéos ».
   */
  function profileKey(s) {
    if (!s) return '';
    const u = new URL(s.url);
    return 'direct:' + u.origin + u.pathname.replace(/\/+$/, '');
  }

  function fileId(s, rel) { return profileKey(s) + '|' + rel; }

  /** En-tête Authorization (Basic, identifiants encodés en UTF-8) ou null. */
  function basicAuth(s) {
    if (!s || !s.username) return null;
    const bytes = new TextEncoder().encode(s.username + ':' + (s.password || ''));
    let bin = '';
    for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]);
    return 'Basic ' + btoa(bin);
  }

  /* ------------------------------------------------------------- plages HTTP */

  /**
   * Analyse un en-tête Range à plage unique.
   * @returns {{start:number,end:number}|null|'unsatisfiable'} bornes incluses ; null si
   *          l'en-tête est absent ou non géré (on renvoie alors tout le fichier).
   */
  function parseRange(header, size) {
    if (!header) return null;
    const m = /^\s*bytes\s*=\s*(\d*)\s*-\s*(\d*)\s*$/i.exec(header);
    if (!m || (m[1] === '' && m[2] === '')) return null;
    let start;
    let end;
    if (m[1] === '') {
      const suffix = Number(m[2]);
      if (suffix === 0) return 'unsatisfiable';
      start = Math.max(0, size - suffix);
      end = size - 1;
    } else {
      start = Number(m[1]);
      if (m[2] !== '' && Number(m[2]) < start) return null;
      end = m[2] === '' ? size - 1 : Math.min(Number(m[2]), size - 1);
    }
    if (start >= size || end < start) return 'unsatisfiable';
    return { start, end };
  }

  /** Flux réduit aux octets [skip, skip + length[ d'un autre flux. */
  function sliceStream(body, skip, length) {
    const reader = body.getReader();
    let toSkip = skip;
    let remaining = length;
    return new ReadableStream({
      async pull(controller) {
        for (;;) {
          if (remaining <= 0) {
            controller.close();
            reader.cancel().catch(() => {});
            return;
          }
          const { done, value } = await reader.read();
          if (done) { controller.close(); return; }
          let chunk = value;
          if (toSkip > 0) {
            if (chunk.byteLength <= toSkip) { toSkip -= chunk.byteLength; continue; }
            chunk = chunk.subarray(toSkip);
            toSkip = 0;
          }
          if (chunk.byteLength > remaining) chunk = chunk.subarray(0, remaining);
          remaining -= chunk.byteLength;
          controller.enqueue(chunk);
          return;
        }
      },
      cancel(reason) { return reader.cancel(reason); },
    });
  }

  /* --------------------------------------------------------------- IndexedDB */

  let dbPromise = null;

  function openDB() {
    if (dbPromise) return dbPromise;
    dbPromise = new Promise((resolve, reject) => {
      const req = indexedDB.open(DB_NAME, DB_VERSION);
      req.onupgradeneeded = () => {
        const d = req.result;
        const make = (name, opts) => { if (!d.objectStoreNames.contains(name)) d.createObjectStore(name, opts); };
        make('kv');                                     // réglages, sous-titres des vidéos téléchargées…
        make('downloads', { keyPath: 'id' });           // état des téléchargements
        make('chunks', { keyPath: ['id', 'i'] });       // blocs de CHUNK_SIZE octets
        make('listings', { keyPath: 'key' });           // dernières listes de dossiers (hors ligne)
        make('positions', { keyPath: 'id' });           // positions de lecture
      };
      req.onsuccess = () => {
        const d = req.result;
        d.onversionchange = () => { d.close(); dbPromise = null; };
        d.onclose = () => { dbPromise = null; };
        resolve(d);
      };
      req.onerror = () => { dbPromise = null; reject(req.error); };
    });
    return dbPromise;
  }

  function settle(request) {
    return new Promise((resolve, reject) => {
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    });
  }

  /** Exécute fn(stores, tx) dans une transaction et attend sa validation. */
  async function transact(names, mode, fn) {
    for (let attempt = 0; ; attempt++) {
      const d = await openDB();
      let tx;
      try {
        tx = d.transaction(names, mode);
      } catch (err) {
        // Connexion fermée par le système (iOS après une mise en veille) : on la rouvre une fois.
        if (attempt === 0 && err && err.name === 'InvalidStateError') { dbPromise = null; continue; }
        throw err;
      }
      const committed = new Promise((resolve, reject) => {
        tx.oncomplete = () => resolve();
        tx.onerror = () => reject(tx.error);
        tx.onabort = () => reject(tx.error || new DOMException('Transaction annulée', 'AbortError'));
      });
      const stores = Array.isArray(names) ? names.map((n) => tx.objectStore(n)) : tx.objectStore(names);
      const [value] = await Promise.all([fn(stores, tx), committed]);
      return value;
    }
  }

  const allChunks = (id) => IDBKeyRange.bound([id, 0], [id, Infinity]);

  const db = {
    get: (store, key) => transact(store, 'readonly', (s) => settle(s.get(key))),
    getAll: (store) => transact(store, 'readonly', (s) => settle(s.getAll())),
    put: (store, value, key) => transact(store, 'readwrite', (s) => settle(key === undefined ? s.put(value) : s.put(value, key))),
    del: (store, key) => transact(store, 'readwrite', (s) => settle(s.delete(key))),
    delRange: (store, range) => transact(store, 'readwrite', (s) => settle(s.delete(range))),
    /** Paires [clé, valeur] d'un intervalle de clés. */
    entries: (store, range) => transact(store, 'readonly', (s) => new Promise((resolve, reject) => {
      const out = [];
      const req = s.openCursor(range);
      req.onsuccess = () => {
        const cursor = req.result;
        if (!cursor) return resolve(out);
        out.push([cursor.key, cursor.value]);
        cursor.continue();
      };
      req.onerror = () => reject(req.error);
    })),
    clear: (store) => transact(store, 'readwrite', (s) => settle(s.clear())),
    getChunk: (id, i) => transact('chunks', 'readonly', (s) => settle(s.get([id, i]))),
    /** Écrit un bloc et l'état du téléchargement dans la même transaction (reprise cohérente). */
    putChunk: (record, i, data) => transact(['chunks', 'downloads'], 'readwrite', ([chunks, downloads]) => {
      chunks.put({ id: record.id, i, data });
      return settle(downloads.put(record));
    }),
    deleteChunks: (id) => transact('chunks', 'readwrite', (s) => settle(s.delete(allChunks(id)))),
    deleteDownload: (id) => transact(['chunks', 'downloads', 'kv'], 'readwrite', ([chunks, downloads, kv]) => {
      chunks.delete(allChunks(id));
      kv.delete('subs|' + id);
      return settle(downloads.delete(id));
    }),
  };

  const chunkSize = (data) => (data instanceof Blob ? data.size : (data && (data.byteLength != null ? data.byteLength : data.length)) || 0);

  /**
   * Copie tous les blocs de oldId vers newId, puis vérifie qu'ils sont tous là, de même taille.
   * Les anciens blocs ne sont pas touchés : ils ne sont effacés (deleteDownload) qu'une fois la copie
   * vérifiée et le nouvel enregistrement écrit. Renvoie le nombre de blocs copiés.
   */
  db.copyChunks = async (oldId, newId) => {
    const keys = await transact('chunks', 'readonly', (s) => settle(s.getAllKeys(allChunks(oldId))));
    for (const key of keys) {
      const chunk = await db.getChunk(oldId, key[1]);
      if (!chunk) throw new Error('Bloc manquant n° ' + key[1]);
      await transact('chunks', 'readwrite', (s) => settle(s.put({ id: newId, i: key[1], data: chunk.data })));
    }
    const copied = await transact('chunks', 'readonly', (s) => settle(s.getAll(allChunks(newId))));
    if (copied.length !== keys.length) throw new Error('Copie incomplète des blocs (' + copied.length + ' / ' + keys.length + ').');
    const sizes = new Map();
    for (const key of keys) sizes.set(key[1], chunkSize((await db.getChunk(oldId, key[1]) || {}).data));
    for (const c of copied) if (sizes.get(c.i) !== chunkSize(c.data)) throw new Error('Bloc n° ' + c.i + ' copié incomplet.');
    return keys.length;
  };

  const getSettings = () => db.get('kv', 'settings').then((s) => s || null);
  const setSettings = (s) => (s ? db.put('kv', s, 'settings') : db.del('kv', 'settings'));
  /**
   * Identifiants du site qui héberge l'app (s'il en demande, ex. dossier pCloud), distincts de ceux
   * du kDrive : { username, password }. Servent uniquement à lire les fichiers de l'app (mises à jour).
   */
  const getHostAuth = () => db.get('kv', 'host-auth').then((s) => (s && s.username ? s : null));
  const setHostAuth = (s) => (s && s.username ? db.put('kv', { username: s.username, password: s.password || '' }, 'host-auth') : db.del('kv', 'host-auth'));

  /* ---------------------------------------------- lecture des fichiers locaux */

  function toBytes(data, from, to) {
    if (data instanceof Blob) {
      const part = data.slice(from, to);
      const buf = part.arrayBuffer ? part.arrayBuffer() : new Response(part).arrayBuffer();
      return buf.then((b) => new Uint8Array(b));
    }
    const end = Math.min(to, data.byteLength);
    return Promise.resolve(new Uint8Array(data, from, Math.max(0, end - from)));
  }

  /** Flux des octets [start, end] d'un fichier téléchargé, lu bloc par bloc (mémoire bornée). */
  function chunkStream(rec, start, end) {
    const size = rec.chunkSize;
    let pos = start;
    return new ReadableStream({
      async pull(controller) {
        try {
          if (pos > end) { controller.close(); return; }
          const index = Math.floor(pos / size);
          const chunk = await db.getChunk(rec.id, index);
          if (!chunk) throw new Error('Bloc manquant n° ' + index);
          const base = index * size;
          const bytes = await toBytes(chunk.data, pos - base, Math.min(end + 1 - base, size));
          if (!bytes.byteLength) throw new Error('Bloc tronqué n° ' + index);
          pos += bytes.byteLength;
          controller.enqueue(bytes);
          if (pos > end) controller.close();
        } catch (err) {
          controller.error(err);
        }
      },
    }, { highWaterMark: 1 });
  }

  /** Réponse HTTP (200 ou 206) construite à partir d'un fichier téléchargé. */
  function offlineResponse(rec, rangeHeader, method) {
    const total = rec.size;
    const range = parseRange(rangeHeader, total);
    const headers = new Headers({
      'Content-Type': rec.mime || mimeFor(rec.name),
      'Accept-Ranges': 'bytes',
      'Cache-Control': 'no-store',
      'X-DAVideo-Source': 'offline',
    });
    if (range === 'unsatisfiable') {
      headers.set('Content-Range', 'bytes */' + total);
      return new Response(null, { status: 416, headers });
    }
    const start = range ? range.start : 0;
    const end = range ? range.end : total - 1;
    headers.set('Content-Length', String(Math.max(0, end - start + 1)));
    if (range) headers.set('Content-Range', 'bytes ' + start + '-' + end + '/' + total);
    const body = method === 'HEAD' || end < start ? null : chunkStream(rec, start, end);
    return new Response(body, { status: range ? 206 : 200, headers });
  }

  g.DAV = {
    DB_NAME, CHUNK_SIZE, ROUTE, VIDEO_TYPES,
    extOf, stem, mimeFor, kindOf, pickType,
    safeDecode, displayDecode, canonSegment, encodePath, segments, nameOf, parentOf,
    rootUrl, profileKey, fileId, basicAuth,
    parseRange, sliceStream, chunkStream, offlineResponse,
    openDB, db, getSettings, setSettings, getHostAuth, setHostAuth,
  };
})(self);
