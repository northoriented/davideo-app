/* DAVidéo — sous-titres : détection des fichiers .srt/.vtt et conversion SRT → WebVTT. */

const { rootUrl, basicAuth, extOf, stem } = self.DAV;

/** Décode un fichier texte : UTF-8 si valide, sinon Windows-1252 (fréquent pour les .srt français). */
export function decodeText(buffer) {
  const bytes = new Uint8Array(buffer);
  if (bytes[0] === 0xff && bytes[1] === 0xfe) return new TextDecoder('utf-16le').decode(bytes);
  if (bytes[0] === 0xfe && bytes[1] === 0xff) return new TextDecoder('utf-16be').decode(bytes);
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  } catch (_) {
    return new TextDecoder('windows-1252').decode(bytes);
  }
}

const TIMESTAMP = /(\d+):(\d{1,2}):(\d{1,2})[,.](\d{1,3})/g;

export function srtToVtt(text) {
  const lines = text.replace(/^﻿/, '').replace(/\r\n?/g, '\n').split('\n');
  const out = lines.map((line) => {
    if (line.includes('-->')) {
      return line.replace(TIMESTAMP, (_, h, m, s, ms) =>
        `${h.padStart(2, '0')}:${m.padStart(2, '0')}:${s.padStart(2, '0')}.${ms.padEnd(3, '0')}`);
    }
    return line.replace(/\{\\[^}]*\}/g, ''); // balises ASS du type {\an8}
  });
  return 'WEBVTT\n\n' + out.join('\n').trim() + '\n';
}

export function toVtt(buffer, name) {
  const text = decodeText(buffer).replace(/^﻿/, '');
  if (extOf(name) === 'vtt') return /^WEBVTT/.test(text) ? text : 'WEBVTT\n\n' + text;
  return srtToVtt(text);
}

/** Télécharge un sous-titre ({ rel, name }) depuis le kDrive et le convertit en WebVTT. */
export async function fetchVtt(settings, sub) {
  const auth = basicAuth(settings);
  if (!auth || !settings.password) throw new Error('connexion à kDrive requise');
  let res;
  try {
    res = await fetch(rootUrl(settings, document.baseURI) + sub.rel, { headers: { Authorization: auth }, credentials: 'omit', cache: 'no-store' });
  } catch (_) {
    throw new Error('kDrive injoignable');
  }
  if (!res.ok) throw new Error('HTTP ' + res.status);
  return toVtt(await res.arrayBuffer(), sub.name);
}

/* ------------------------------------------------------------ libellés/langues */

const ISO3 = {
  fre: 'fr', fra: 'fr', eng: 'en', spa: 'es', ger: 'de', deu: 'de', ita: 'it', por: 'pt',
  dut: 'nl', nld: 'nl', jpn: 'ja', chi: 'zh', zho: 'zh', rus: 'ru', ara: 'ar', kor: 'ko',
};
const WORDS = {
  french: 'fr', francais: 'fr', 'français': 'fr', vf: 'fr', vff: 'fr', vfq: 'fr', vfi: 'fr',
  english: 'en', anglais: 'en', spanish: 'es', espanol: 'es', 'español': 'es', german: 'de',
  deutsch: 'de', italian: 'it', italiano: 'it', portuguese: 'pt', japanese: 'ja', dutch: 'nl',
};
const FLAGS = { forced: 'forcés', sdh: 'SDH', cc: 'CC', hi: 'malentendants' };

let languageNames = null;
function languageName(code) {
  try {
    if (!languageNames) languageNames = new Intl.DisplayNames(['fr'], { type: 'language', fallback: 'none' });
    const name = languageNames.of(code);
    return name ? name.charAt(0).toUpperCase() + name.slice(1) : '';
  } catch (_) {
    return '';
  }
}

function asLanguage(token) {
  const low = token.toLowerCase();
  if (WORDS[low]) return WORDS[low];
  if (ISO3[low]) return ISO3[low];
  if (/^[a-z]{2}(-[a-z0-9]{2,8})?$/i.test(token) && languageName(token)) return token;
  return '';
}

/** Libellé et langue à partir des mots situés entre le nom de la vidéo et l'extension. */
export function describeSubtitle(tokens) {
  let lang = '';
  const flags = [];
  const others = [];
  for (const token of tokens) {
    const low = token.toLowerCase();
    if (FLAGS[low]) flags.push(FLAGS[low]);
    else if (!lang && asLanguage(token)) lang = asLanguage(token);
    else others.push(token);
  }
  let label = (lang && languageName(lang)) || others.join(' ') || 'Sous-titres';
  if (flags.length) label += ' (' + flags.join(', ') + ')';
  return { lang, label };
}

/** Sous-titres associés à une vidéo dans la même liste : « Film.srt », « Film.fr.srt », « Film.en.forced.vtt »… */
export function findSubtitles(items, video) {
  const base = stem(video.name).toLowerCase();
  const found = [];
  for (const item of items) {
    if (item.kind !== 'subtitle') continue;
    const name = item.name;
    if (!name.toLowerCase().startsWith(base)) continue;
    const middle = name.slice(base.length, name.length - extOf(name).length - 1);
    if (middle && !/^[\s._-]/.test(middle)) continue; // « Film2.srt » n'appartient pas à « Film »
    const tokens = middle.split(/[\s._-]+/).filter(Boolean);
    found.push({ rel: item.rel, name, fileid: item.fileid, ...describeSubtitle(tokens) });
  }
  return found;
}
