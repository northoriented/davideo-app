/*
 * DAVidéo 3 — kDrive (Infomaniak) par WebDAV.
 *
 * Connexion : ID du kDrive, e-mail du compte Infomaniak et mot de passe d'application, gardés sur
 * l'appareil (IndexedDB, réglages « settings » que le service worker lit aussi pour relayer la
 * lecture). Ils ne sont envoyés qu'au WebDAV du kDrive (https://<ID>.connect.kdrive.infomaniak.com).
 *
 * Bibliothèque : PROPFIND (Depth 1 ; Depth infinity pour l'index), MKCOL, MOVE sans jamais écraser
 * (Overwrite: F), DELETE (corbeille du kDrive).
 * Lecture, sous-titres, images et téléchargements : relais du service worker (__dav__/f/…), qui
 * ajoute l'identification ; le lecteur vidéo ne sait pas l'envoyer lui-même.
 *
 * Les éléments gardent le format des listes de DAVidéo 2 : { name, rel, isDir, size, mtime, type, kind }.
 * rel : chemin relatif au dossier de départ, segments encodés par encodeURIComponent, « / » final
 * pour un dossier.
 */

const { kindOf, segments, safeDecode, rootUrl, basicAuth, getSettings, setSettings, ROUTE } = self.DAV;

/** Fichiers techniques jamais affichés (macOS, Synology, Windows…). */
const HIDDEN = /^(\.|@eaDir$|@Recycle$|@Recently-Snapshot$|#recycle$|#snapshot$|\$RECYCLE\.BIN$|System Volume Information$|lost\+found$|Thumbs\.db$|desktop\.ini$)/i;
const PROPS = '<?xml version="1.0" encoding="utf-8"?><d:propfind xmlns:d="DAV:"><d:prop>'
  + '<d:resourcetype/><d:getcontentlength/><d:getlastmodified/><d:getcontenttype/></d:prop></d:propfind>';

/** Adresse WebDAV d'un kDrive d'après son ID (ou le faux kDrive des tests). */
export function driveUrl(driveId) {
  const test = self.DAVIDEO_TEST && self.DAVIDEO_TEST.driveUrl;
  if (test) return test.replace(/\/*$/, '/');
  return `https://${driveId}.connect.kdrive.infomaniak.com/`;
}

/** Page « Corbeille » du kDrive sur le site d'Infomaniak. */
export const trashPage = (settings) => (settings && settings.driveId
  ? `https://ksuite.infomaniak.com/kdrive/app/drive/${encodeURIComponent(settings.driveId)}/trash`
  : 'https://ksuite.infomaniak.com/kdrive');

/* ------------------------------------------------------------------- erreurs */

/** Erreur du WebDAV. kind : 'auth' | 'network' | 'notfound' | 'exists' | 'full' | 'http'. */
export class DriveError extends Error {
  constructor(status, message) {
    super(message);
    this.name = 'DriveError';
    this.status = status;
    this.result = status; // nom repris de DAVidéo 2 (erreurs de l'API pCloud)
    this.kind = status === 401 || status === 403 ? 'auth'
      : status === -1 ? 'network'
        : status === 404 ? 'notfound'
          : status === 412 || status === 405 ? 'exists'
            : status === 507 ? 'full' : 'http';
  }
}
export { DriveError as ApiError };

const MESSAGES = {
  401: 'kDrive refuse l’e-mail ou le mot de passe d’application.',
  403: 'Accès refusé par kDrive pour cet élément.',
  404: 'Élément introuvable sur kDrive (supprimé ou déplacé ?).',
  409: 'Le dossier de destination n’existe pas (ou plus) sur kDrive.',
  412: 'Un élément de ce nom existe déjà.',
  423: 'Cet élément est verrouillé sur kDrive (modification en cours ailleurs).',
  507: 'Votre kDrive est plein.',
};
const failure = (status, fallback) => new DriveError(status, MESSAGES[status] || fallback || `kDrive a répondu HTTP ${status}.`);
const offline = () => new DriveError(-1, navigator.onLine === false ? 'Hors ligne : impossible de joindre kDrive.' : 'Impossible de joindre kDrive. Vérifiez votre connexion.');

/* ------------------------------------------------------------------- session */

let session = null; // réglages enregistrés quand e-mail et mot de passe y sont
let loading = null;
const listeners = new Set();
const usable = (s) => !!(s && s.mode === 'kdrive' && s.url && s.username && s.password);

/** Prévient des changements de connexion ; renvoie la fonction de désabonnement. */
export function onSession(fn) {
  listeners.add(fn);
  return () => listeners.delete(fn);
}
const changed = () => listeners.forEach((fn) => { try { fn(session); } catch (_) { /* vue fermée */ } });

/** Connexion enregistrée (lecture locale, immédiate), ou null. */
export function loadSession() {
  if (!loading) {
    loading = getSettings().catch(() => null).then((s) => {
      session = usable(s) ? s : null;
      if (session) setLibraryRoot(new URL(session.url).pathname);
      return session;
    });
  }
  return loading;
}

/** Connexion courante (après loadSession), ou null. */
export const currentSession = () => session;
/** Connexion utilisable : identifiants présents et pas refusés par kDrive. */
export const connected = () => !!(session && !session.invalid);

/** Réglages à enregistrer pour un kDrive : ID (chiffres), dossier de départ facultatif. */
export function buildSettings({ driveId, email, password, root = '' }) {
  const id = String(driveId || '').trim();
  const folder = segments(String(root || '').trim()).map((s) => encodeURIComponent(safeDecode(s))).join('/');
  return {
    mode: 'kdrive',
    driveId: id,
    url: driveUrl(id) + (folder ? folder + '/' : ''),
    username: String(email || '').trim(),
    password: String(password || ''),
  };
}

/**
 * Vérifie les identifiants auprès du kDrive (PROPFIND du dossier de départ), puis les enregistre.
 * Lève une DriveError lisible.
 */
export async function login(candidate) {
  if (!/^\d+$/.test(candidate.driveId)) throw new DriveError(0, 'L’ID du kDrive est un nombre (par exemple 1234567) : il figure dans l’adresse de kDrive sur le Web.');
  if (!candidate.username || !candidate.password) throw new DriveError(0, 'Saisissez l’e-mail du compte Infomaniak et le mot de passe d’application.');
  const res = await request('PROPFIND', candidate.url, { settings: candidate, headers: { Depth: '0' }, body: PROPS });
  if (res.body) res.body.cancel().catch(() => {});
  if (res.status === 401) throw new DriveError(401, 'kDrive refuse l’e-mail ou le mot de passe. Si la double authentification est active sur le compte Infomaniak, il faut un mot de passe d’application (réglages de sécurité du compte).');
  if (res.status === 404) throw new DriveError(404, 'Dossier de départ introuvable sur ce kDrive.');
  if (res.status !== 207) throw failure(res.status);
  await saveSession(candidate);
}

async function saveSession(s) {
  const clean = { ...s };
  delete clean.invalid;
  await setSettings(clean);
  session = clean;
  loading = Promise.resolve(clean);
  setLibraryRoot(new URL(clean.url).pathname);
  changed();
}

/** Oublie le mot de passe sur cet appareil (ID, e-mail et dossier restent pour le formulaire). */
export async function forgetSession() {
  const s = await getSettings().catch(() => null);
  if (s) await setSettings({ ...s, password: '' }).catch(() => {});
  session = null;
  loading = Promise.resolve(null);
  changed();
}

function setInvalid(invalid) {
  if (!session || !!session.invalid === invalid) return;
  session = { ...session, invalid };
  if (!invalid) delete session.invalid;
  loading = Promise.resolve(session);
  changed();
}

/** Connexion : écran de DAVidéo (plus de page externe comme avec pCloud). */
export function startLogin(returnHash = '#/browse/') {
  try { sessionStorage.setItem('davideo3.login.return', returnHash); } catch (_) { /* rien */ }
  location.hash = '#/login';
}

/** E-mail du compte. */
export async function accountEmail() {
  const s = session || await loadSession();
  return (s && s.username) || '';
}

/* --------------------------------------------------------------------- appels */

/** Requête WebDAV authentifiée vers une adresse absolue du kDrive. Lève DriveError(-1) si injoignable. */
async function request(method, url, { settings = session, headers = {}, body, signal } = {}) {
  const h = new Headers(headers);
  const auth = basicAuth(settings);
  if (auth) h.set('Authorization', auth);
  if (body && !h.has('Content-Type')) h.set('Content-Type', 'application/xml; charset=utf-8');
  try {
    return await fetch(url, { method, headers: h, body, credentials: 'omit', cache: 'no-store', redirect: 'follow', signal });
  } catch (err) {
    if (err && err.name === 'AbortError') throw err;
    throw offline();
  }
}

/** Requête sur un élément de la bibliothèque ; un refus d'identification marque la connexion à refaire. */
async function call(method, rel, opts = {}) {
  const s = session || await loadSession();
  if (!s) throw new DriveError(401, 'Connexion à kDrive requise.');
  const res = await request(method, urlOf(rel, s), { ...opts, settings: s });
  const mine = session && session.password === s.password;
  if (res.status === 401 && mine) setInvalid(true);
  else if (res.status < 400 && mine && session.invalid) setInvalid(false);
  return res;
}

/** Adresse absolue d'un rel. */
export const urlOf = (rel, s = session) => rootUrl(s, document.baseURI) + String(rel || '');

/* -------------------------------------------------------------- bibliothèque */

let root = ''; // chemin du dossier de départ sur le serveur (« /Vidéos »)

/** Dossier de départ (chemin de l'adresse WebDAV enregistrée). */
export function setLibraryRoot(path) {
  const segs = segments(path).map(safeDecode);
  root = segs.length ? '/' + segs.join('/') : '';
}

/** Chemin lisible sur le kDrive (« /Films/Série ») d'un rel. */
export const apiPath = (rel) => (root + '/' + segments(rel).map(safeDecode).join('/')).replace(/(.)\/$/, '$1');

const NFC = (s) => String(s).normalize('NFC');

/** Réponses d'un PROPFIND : [{ path (décodé), isDir, size, mtime, type }]. */
export function parseMultistatus(xmlText) {
  const doc = new DOMParser().parseFromString(xmlText, 'application/xml');
  const out = [];
  for (const r of doc.getElementsByTagNameNS('DAV:', 'response')) {
    const hrefEl = r.getElementsByTagNameNS('DAV:', 'href')[0];
    if (!hrefEl) continue;
    // Propriétés « 200 OK » seulement (les absentes sont regroupées dans un propstat 404).
    let prop = null;
    for (const ps of r.getElementsByTagNameNS('DAV:', 'propstat')) {
      const status = (ps.getElementsByTagNameNS('DAV:', 'status')[0] || {}).textContent || '';
      if (/\s2\d\d\s/.test(status + ' ')) { prop = ps.getElementsByTagNameNS('DAV:', 'prop')[0]; break; }
    }
    if (!prop) continue;
    const one = (name) => { const el = prop.getElementsByTagNameNS('DAV:', name)[0]; return el ? el.textContent : ''; };
    const rt = prop.getElementsByTagNameNS('DAV:', 'resourcetype')[0];
    const isDir = !!(rt && rt.getElementsByTagNameNS('DAV:', 'collection').length);
    let path;
    try { path = new URL(hrefEl.textContent.trim(), 'https://x.invalid').pathname; } catch (_) { continue; }
    out.push({ path: safeDecode(path), isDir, size: Number(one('getcontentlength')) || 0, mtime: Date.parse(one('getlastmodified')) || 0, type: one('getcontenttype') });
  }
  return out;
}

/** Élément au format des listes de l'app. */
function toItem(parentRel, name, entry) {
  const item = {
    name,
    rel: parentRel + encodeURIComponent(name) + (entry.isDir ? '/' : ''),
    isDir: entry.isDir,
    size: entry.isDir ? 0 : entry.size,
    mtime: entry.mtime,
    type: entry.type || '',
    kind: kindOf(name, entry.isDir),
  };
  return item;
}

/** Chemin serveur décodé d'un rel (pour reconnaître le dossier lui-même dans un PROPFIND). */
const serverPath = (rel) => {
  const base = new URL(urlOf('', session)).pathname;
  return NFC(safeDecode(base + String(rel || '')).replace(/\/+$/, ''));
};

async function propfind(rel, depth, { signal } = {}) {
  const res = await call('PROPFIND', rel, { headers: { Depth: depth }, body: PROPS, signal });
  if (res.status !== 207) {
    if (res.body) res.body.cancel().catch(() => {});
    throw failure(res.status);
  }
  return parseMultistatus(await res.text());
}

/** Éléments d'un dossier (fichiers techniques masqués). hidden : true pour les garder, marqués. */
async function listing(rel, { signal, hidden = false } = {}) {
  const here = serverPath(rel);
  const items = [];
  const seen = new Set();
  for (const e of await propfind(rel, '1', { signal })) {
    const path = NFC(e.path.replace(/\/+$/, ''));
    if (path === here) continue;
    const name = e.path.replace(/\/+$/, '').split('/').pop();
    if (!name || seen.has(name)) continue;
    seen.add(name);
    const isHidden = HIDDEN.test(name);
    if (isHidden && !hidden) continue;
    const item = toItem(rel, name, e);
    if (hidden) item.hidden = isHidden;
    items.push(item);
  }
  return items;
}

/** Éléments d'un dossier, au format des listes de l'app. */
export const listFolder = (rel, opts = {}) => listing(rel, opts);

/** Liste d'un dossier, fichiers techniques compris (marqués « hidden ») : { items }. */
export async function listFolderWithId(rel, { signal } = {}) {
  return { folderid: undefined, items: await listing(rel, { signal, hidden: true }) };
}

/**
 * Toute la bibliothèque en une requête (Depth: infinity), rangée par dossier : Map(rel → items).
 * Lève une erreur si le serveur refuse (on parcourt alors les dossiers un par un). Le WebDAV de
 * kDrive (SabreDAV) accepte la requête mais ne répond que pour le premier niveau, sans le dire :
 * des sous-dossiers sans aucun élément plus profond signalent cette réponse tronquée.
 */
export async function listTree({ signal } = {}) {
  const entries = await propfind('', 'infinity', { signal });
  const base = serverPath('');
  const baseDepth = base.split('/').filter(Boolean).length;
  const folders = new Map([['', []]]);
  let subfolders = 0;
  let deepest = 0;
  for (const e of entries) {
    const raw = e.path.replace(/\/+$/, '');
    const norm = NFC(raw);
    if (norm === base || !norm.startsWith(base + '/')) continue;
    // Segments sous la racine, tels que le serveur les écrit (sans normalisation : ils servent aux requêtes).
    const segs = raw.split('/').filter(Boolean).slice(baseDepth);
    const name = segs.pop();
    if (!name || HIDDEN.test(name) || segs.some((seg) => HIDDEN.test(seg))) continue;
    deepest = Math.max(deepest, segs.length + 1);
    const parentRel = segs.length ? segs.map((seg) => encodeURIComponent(seg)).join('/') + '/' : '';
    if (!folders.has(parentRel)) folders.set(parentRel, []);
    const item = toItem(parentRel, name, e);
    folders.get(parentRel).push(item);
    if (item.isDir) {
      if (!segs.length) subfolders += 1;
      if (!folders.has(item.rel)) folders.set(item.rel, []);
    }
  }
  if (subfolders && deepest < 2) throw new DriveError(501, 'Lecture récursive non prise en charge par le serveur.');
  return folders;
}

/** Métadonnées d'un fichier : { size, modified, contenttype } (format proche de celui de pCloud). */
export async function fileMeta(item, { signal } = {}) {
  const [e] = await propfind(item.rel, '0', { signal });
  if (!e) throw failure(404);
  return { size: e.size, modified: e.mtime ? new Date(e.mtime).toUTCString() : '', contenttype: e.type, isfolder: e.isDir };
}

/** Crée le dossier « name » dans parentRel. reuse : un dossier existant convient. */
export async function createFolder(parentRel, name, { reuse = false } = {}) {
  const rel = parentRel + encodeURIComponent(name) + '/';
  const res = await call('MKCOL', rel);
  if (res.body) res.body.cancel().catch(() => {});
  if (res.status === 405) { // MKCOL sur un élément existant
    if (reuse) return { rel, metadata: {} };
    throw new DriveError(412, 'Un élément de ce nom existe déjà.');
  }
  if (res.status !== 201 && res.status !== 200) throw failure(res.status);
  return { rel, metadata: {} };
}

/* --------------------------------------------------- « liens » (relais du SW) */

let last = null; // diagnostic : dernière lecture { ok, message, at }

export const lastDirect = () => last;
export const noteSource = (ok, message) => { last = { ok, message, at: Date.now() }; };

/** Relais du service worker pour un fichier (lecture, sous-titres, images). */
export const relayUrl = (item) => new URL(ROUTE + 'f/' + item.rel + (item.size ? '?s=' + item.size : ''), document.baseURI).href;

/*
 * Avec pCloud, DAVidéo 2 obtenait un lien direct par fichier. kDrive n'en donne pas : tout passe par
 * le relais du service worker. Ces fonctions gardent leur nom pour le reste de l'app.
 */
export const cachedLink = () => null;
export const forgetLink = () => {};
export async function fileLink(item) { return item && connected() ? relayUrl(item) : null; }
export async function thumbLink() { return null; }

/* ------------------------------------------- gestion des fichiers (renommer…) */

const sameName = (a, b) => NFC(a) === NFC(b);

/** Le dossier destRel contient-il déjà un élément nommé name (fichiers techniques compris) ? */
export async function destinationHas(destRel, name) {
  const { items } = await listFolderWithId(destRel);
  return items.some((i) => sameName(i.name, name));
}

export class CollisionError extends DriveError {
  constructor(name) {
    super(412, `Un élément nommé « ${name} » existe déjà dans le dossier de destination : rien n’a été écrasé`);
    this.kind = 'exists';
  }
}

const parentRelOf = (rel) => {
  const s = String(rel).replace(/\/+$/, '');
  const i = s.lastIndexOf('/');
  return i < 0 ? '' : s.slice(0, i + 1);
};

/**
 * Renomme ou déplace (MOVE) sans jamais écraser : Overwrite: F, le serveur refuse (412) si la
 * destination existe. fromRel : élément d'origine ; destRel : dossier de destination ; toName : nom.
 */
async function move(fromRel, destRel, toName, isDir) {
  const target = destRel + encodeURIComponent(toName) + (isDir ? '/' : '');
  if (isDir) {
    const from = fromRel.replace(/\/*$/, '/');
    if (target === from) return;
    if (destRel === from || destRel.startsWith(from)) throw new DriveError(409, 'Un dossier ne peut pas être déplacé dans lui-même.');
  }
  // Même nom à la casse près, dans le même dossier : kDrive distingue la casse, un seul MOVE suffit.
  const res = await call('MOVE', isDir ? fromRel.replace(/\/*$/, '/') : fromRel, { headers: { Destination: urlOf(target), Overwrite: 'F' } });
  if (res.body) res.body.cancel().catch(() => {});
  if (res.status === 412) throw new CollisionError(toName);
  if (res.status !== 201 && res.status !== 204) throw failure(res.status);
}

/** Renomme ou déplace un fichier. Le premier paramètre (identifiant pCloud) n'est plus utilisé. */
export async function renameFile(_unused, { destRel, toName, fromRel }) {
  if (fromRel === undefined) throw new DriveError(0, 'Chemin d’origine inconnu.');
  if (parentRelOf(fromRel) === destRel && safeDecode(fromRel.split('/').pop()) === toName) return; // rien à faire
  await move(fromRel, destRel, toName, false);
}

/** Renomme ou déplace un dossier (et tout son contenu). */
export async function renameFolder(_unused, { destRel, toName, fromRel }) {
  if (fromRel === undefined) throw new DriveError(0, 'Chemin d’origine inconnu.');
  await move(fromRel, destRel, toName, true);
}

/** Supprime définitivement un fichier ou un dossier (et son contenu) sur kDrive. */
export async function deleteItem(rel) {
  const res = await call('DELETE', rel);
  if (res.body) res.body.cancel().catch(() => {});
  if (res.status === 404) return; // déjà supprimé
  if (res.status !== 204 && res.status !== 200) throw failure(res.status);
}

/* ------------------------------------------------- corbeille de DAVidéo (sur kDrive) */

/*
 * Infomaniak ne précise pas ce que devient un élément supprimé par WebDAV. « Supprimer » le déplace
 * donc dans un dossier caché du kDrive, .davideo-corbeille/ (au départ de la bibliothèque) :
 *   .davideo-corbeille/<id>/<nom>      l'élément lui-même (MOVE : instantané, même pour un dossier)
 *   .davideo-corbeille/<id>.json       { v, rel, name, isDir, size, deletedAt } pour le restaurer
 * « Restaurer » le remet à sa place (sans écraser) ; « Supprimer définitivement » l'efface.
 * Les éléments de la corbeille occupent de la place sur kDrive tant qu'elle n'est pas vidée.
 */
export const TRASH = '.davideo-corbeille/';
const randomId = () => Date.now().toString(36) + '-' + Array.from(crypto.getRandomValues(new Uint8Array(4)), (b) => b.toString(16).padStart(2, '0')).join('');

async function ensureFolder(rel) {
  const res = await call('MKCOL', rel);
  if (res.body) res.body.cancel().catch(() => {});
  if (res.status !== 201 && res.status !== 200 && res.status !== 405) throw failure(res.status);
}

/** Crée un dossier et ses parents manquants (restauration dans un dossier disparu). */
async function ensureFolders(rel) {
  let path = '';
  for (const seg of segments(rel)) {
    path += seg + '/';
    await ensureFolder(path);
  }
}

async function putText(rel, text) {
  const res = await call('PUT', rel, { headers: { 'Content-Type': 'application/json; charset=utf-8' }, body: text });
  if (res.body) res.body.cancel().catch(() => {});
  if (res.status !== 201 && res.status !== 204 && res.status !== 200) throw failure(res.status);
}

/** Déplacement brut d'un rel vers un autre (sans écraser). */
async function moveRel(fromRel, toRel) {
  const res = await call('MOVE', fromRel, { headers: { Destination: urlOf(toRel), Overwrite: 'F' } });
  if (res.body) res.body.cancel().catch(() => {});
  if (res.status === 412) throw new CollisionError(safeDecode(toRel.replace(/\/+$/, '').split('/').pop()));
  if (res.status !== 201 && res.status !== 204) throw failure(res.status);
}

/** Met un élément (fichier ou dossier) dans la corbeille de DAVidéo. */
export async function trashItem(item) {
  const id = randomId();
  await ensureFolder(TRASH);
  await ensureFolder(TRASH + id + '/');
  const record = { v: 1, rel: item.rel, name: item.name, isDir: !!item.isDir, size: item.size || 0, deletedAt: Date.now() };
  await putText(TRASH + id + '.json', JSON.stringify(record));
  try {
    await moveRel(item.isDir ? item.rel.replace(/\/*$/, '/') : item.rel, TRASH + id + '/' + encodeURIComponent(item.name) + (item.isDir ? '/' : ''));
  } catch (err) {
    await deleteItem(TRASH + id + '.json').catch(() => {});
    await deleteItem(TRASH + id + '/').catch(() => {});
    if (err.kind === 'notfound') return; // déjà supprimé ailleurs
    throw err;
  }
}

/** Contenu de la corbeille : [{ id, rel, name, isDir, size, deletedAt, path }] (plus récents d'abord). */
export async function listTrash() {
  let entries;
  try {
    entries = await listing(TRASH, { hidden: true });
  } catch (err) {
    if (err.kind === 'notfound') return [];
    throw err;
  }
  const ids = entries.filter((e) => !e.isDir && /\.json$/.test(e.name)).map((e) => e.name.slice(0, -5));
  const folders = new Set(entries.filter((e) => e.isDir).map((e) => e.name));
  const out = [];
  for (const id of ids) {
    if (!folders.has(id)) continue; // élément restauré ou effacé ailleurs : fiche orpheline
    try {
      const res = await call('GET', TRASH + encodeURIComponent(id) + '.json');
      if (!res.ok) continue;
      const r = JSON.parse(await res.text());
      if (!r || typeof r.rel !== 'string' || typeof r.name !== 'string') continue;
      const parent = r.rel.replace(/\/+$/, '').split('/').slice(0, -1).join('/');
      out.push({ id, rel: r.rel, name: r.name, isDir: !!r.isDir, size: Number(r.size) || 0, deletedAt: Number(r.deletedAt) || 0, path: apiPath(parent ? parent + '/' : '') });
    } catch (_) { /* fiche illisible : ignorée */ }
  }
  return out.sort((a, b) => b.deletedAt - a.deletedAt);
}

/** Remet un élément de la corbeille à sa place d'origine (dossiers parents recréés si besoin, rien n'est écrasé). */
export async function restoreTrash(entry) {
  const inTrash = TRASH + encodeURIComponent(entry.id) + '/' + encodeURIComponent(entry.name) + (entry.isDir ? '/' : '');
  const parent = entry.rel.replace(/\/+$/, '').split('/').slice(0, -1).join('/');
  try {
    await moveRel(inTrash, entry.rel);
  } catch (err) {
    if (err.status !== 409 || !parent) throw err;
    await ensureFolders(parent + '/'); // dossier d'origine disparu entre-temps
    await moveRel(inTrash, entry.rel);
  }
  await deleteItem(TRASH + encodeURIComponent(entry.id) + '/').catch(() => {});
  await deleteItem(TRASH + encodeURIComponent(entry.id) + '.json').catch(() => {});
}

/** Efface définitivement un élément de la corbeille. */
export async function purgeTrash(entry) {
  await deleteItem(TRASH + encodeURIComponent(entry.id) + '/');
  await deleteItem(TRASH + encodeURIComponent(entry.id) + '.json');
}

/* -------------------------------------------- quota (Réglages › Stockage) */

/** Espace du kDrive : { used, available } en octets, ou null. */
export async function quota() {
  try {
    const s = session || await loadSession();
    if (!s) return null;
    const res = await request('PROPFIND', driveUrl(s.driveId), {
      settings: s, headers: { Depth: '0' },
      body: '<?xml version="1.0"?><d:propfind xmlns:d="DAV:"><d:prop><d:quota-used-bytes/><d:quota-available-bytes/></d:prop></d:propfind>',
    });
    if (res.status !== 207) return null;
    const doc = new DOMParser().parseFromString(await res.text(), 'application/xml');
    const num = (n) => Number((doc.getElementsByTagNameNS('DAV:', n)[0] || {}).textContent);
    const used = num('quota-used-bytes');
    const available = num('quota-available-bytes');
    return Number.isFinite(used) && Number.isFinite(available) ? { used, available } : null;
  } catch (_) {
    return null;
  }
}

/** Réglages tels qu'enregistrés (pour pré-remplir le formulaire de connexion). */
export const savedSettings = () => getSettings().catch(() => null);
