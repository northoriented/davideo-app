/* DAVidéo 3 — vue Réglages. */

import { h, navBar, toast, fmtBytes, fmtDateTime } from '../ui.js';
import { clearListingCache, cachedListings, fetchListing, fetchTree } from '../library.js';
import { openTrash } from '../file-ops.js';
import { clearThumbs, thumbCount } from '../thumbnails.js';
import { currentSession, connected, startLogin, lastDirect, onSession, quota } from '../drive.js';
import { hasHostPassword, hostAuth, hostNeedsAuth, hostPasswordForm, forgetHostPassword } from '../host-access.js';

const { segments, safeDecode } = self.DAV;
/** Dossier de départ lisible (« Médias › Films »), ou « Tout le kDrive ». */
const rootLabel = (session) => {
  try {
    const segs = segments(new URL(session.url).pathname).map(safeDecode);
    return segs.length ? segs.join(' › ') : 'Tout le kDrive';
  } catch (_) {
    return '—';
  }
};

export function renderSettings(ctx) {
  const version = h('span', { class: 'row-value' }, '…');
  ctx.swVersion().then((v) => { version.textContent = v || 'inconnue'; });

  const toggle = (label, key, hint) => {
    const input = h('input', { type: 'checkbox', class: 'switch', role: 'switch' });
    input.checked = !!ctx.prefs[key];
    input.addEventListener('change', () => ctx.setPref(key, input.checked));
    return h('label', { class: 'row' },
      h('span', { class: 'row-body' }, h('span', { class: 'row-title' }, label), hint ? h('span', { class: 'row-sub' }, hint) : null),
      input);
  };
  const valueRow = (label, value) => h('div', { class: 'row' },
    h('span', { class: 'row-body' }, h('span', { class: 'row-title' }, label)),
    typeof value === 'string' ? h('span', { class: 'row-value' }, value) : value);
  const linkRow = (title, sub, onclick, extra = '') => h('button', { class: 'row link' + extra, type: 'button', onclick },
    h('span', { class: 'row-body' }, h('span', { class: 'row-title' }, title), sub ? h('span', { class: 'row-sub' }, sub) : null));

  /* ------------------------------------------------------------ compte kDrive */

  const account = h('div', { class: 'list account' });
  const fillAccount = () => {
    const session = currentSession();
    if (!session) {
      account.replaceChildren(
        valueRow('État', 'Non connecté'),
        linkRow('Se connecter à kDrive', 'ID du kDrive, e-mail et mot de passe d’application.', () => startLogin('#/settings')));
      return;
    }
    const ok = connected();
    const space = h('span', { class: 'row-value' }, '…');
    if (ok) {
      quota().then((q) => { space.textContent = q ? `${fmtBytes(q.available)} libres sur ${fmtBytes(q.used + q.available)}` : 'inconnu'; });
    }
    account.replaceChildren(...[
      valueRow('kDrive', 'ID ' + (session.driveId || '?')),
      valueRow('Compte', session.username || '—'),
      valueRow('Dossier de départ', rootLabel(session)),
      h('div', { class: 'row' },
        h('span', { class: 'row-body' }, h('span', { class: 'row-title' }, 'État'),
          ok ? null : h('span', { class: 'row-sub' }, 'kDrive refuse le mot de passe enregistré (retiré ou changé).')),
        h('span', { class: 'row-value' + (ok ? ' ok' : '') }, ok ? 'Connecté' : 'À refaire')),
      ok ? valueRow('Espace', space) : null,
      linkRow(ok ? 'Modifier la connexion' : 'Se reconnecter à kDrive', ok ? 'Autre kDrive, autre dossier de départ ou nouveau mot de passe.' : null, () => startLogin('#/settings')),
      linkRow('Se déconnecter', 'Les vidéos téléchargées restent sur l’appareil.', async () => {
        if (!confirm('Se déconnecter de kDrive ? Le mot de passe est effacé de cet appareil (l’ID et l’e-mail restent) ; les vidéos téléchargées restent disponibles.')) return;
        await ctx.logout();
      }, ' danger'),
    ].filter(Boolean)); // replaceChildren() écrirait « null »
  };
  fillAccount();
  const offSession = onSession(() => { if (account.isConnected) fillAccount(); });

  /* ------------------------------------------- hébergement de l'app (facultatif) */

  // Seulement si le site qui héberge l'app demande un mot de passe (ex. dossier pCloud).
  const hosting = h('div');
  const hostingSection = h('div', { class: 'section', hidden: true }, h('h2', { class: 'section-title' }, 'Hébergement de l’app'), hosting,
    h('p', { class: 'footnote' }, 'Le site qui héberge DAVidéo demande un mot de passe : l’app de l’écran d’accueil (ou du Dock sur Mac) en a besoin pour installer les nouvelles versions. Il ne sert qu’à lire les fichiers de l’app et reste sur cet appareil ; le mot de passe du kDrive n’est jamais envoyé à ce site.'));
  const fillHosting = () => {
    if (hasHostPassword()) {
      hosting.replaceChildren(h('div', { class: 'list' },
        valueRow('Mot de passe', h('span', { class: 'row-value ok' }, 'Enregistré')),
        valueRow('Identifiant', hostAuth().username),
        linkRow('Retirer le mot de passe', 'Les mises à jour pourront échouer depuis l’écran d’accueil.', async () => {
          if (!confirm('Retirer de cet appareil le mot de passe du site qui héberge l’app ?')) return;
          await forgetHostPassword();
          fillHosting();
          toast('Mot de passe retiré de cet appareil.');
        }, ' danger')));
    } else {
      hosting.replaceChildren(hostPasswordForm({
        onSaved: () => {
          fillHosting();
          ctx.hostAuthChanged();
          toast('Mot de passe enregistré sur cet appareil.');
        },
      }));
    }
  };
  fillHosting();
  // Section montrée si un mot de passe est enregistré, si le site en demande un, ou si la dernière
  // mise à jour a échoué faute de l'avoir.
  const revealHosting = () => self.DAV.db.get('kv', 'sw-install-error').then((e) => {
    if (e && /hébergement/i.test(e.message || '')) hostingSection.hidden = false;
  }, () => {});
  if (hasHostPassword()) hostingSection.hidden = false;
  else {
    hostNeedsAuth().then((need) => { if (need) hostingSection.hidden = false; });
    revealHosting();
  }

  /* --------------------------------------------------------------- diagnostic */

  const thumbsValue = h('span', { class: 'row-value' }, '…');
  thumbCount().then((n) => { thumbsValue.textContent = String(n); }, () => { thumbsValue.textContent = 'inconnu'; });
  const direct = lastDirect();
  // Échec de la dernière mise à jour (noté par le service worker ou par la vérification).
  const updateSub = h('span', { class: 'row-sub' });
  const updateRow = h('div', { class: 'row', hidden: true },
    h('span', { class: 'row-body' }, h('span', { class: 'row-title' }, 'Dernière mise à jour'), updateSub),
    h('span', { class: 'row-value' }, 'Échec'));
  const refreshUpdateRow = () => self.DAV.db.get('kv', 'sw-install-error').then((e) => {
    updateRow.hidden = !(e && e.message);
    if (updateRow.hidden) return;
    if (/hébergement/i.test(e.message)) hostingSection.hidden = false;
    updateSub.textContent = (e.version ? `${e.version} : ` : '') + e.message + (e.at ? ` (${fmtDateTime(e.at)})` : '');
  }, () => {});
  refreshUpdateRow();

  // « Rechercher une mise à jour » : l'étape en cours s'affiche sur la ligne, le résultat en message.
  const updateValue = h('span', { class: 'row-value' });
  let checking = false;
  const updateButton = linkRow('Rechercher une mise à jour', null, async () => {
    if (checking) return; // déjà en cours : la ligne et le message le disent
    checking = true;
    updateButton.setAttribute('aria-busy', 'true');
    updateValue.classList.remove('ok');
    try {
      const result = await ctx.checkForUpdate((step) => { updateValue.textContent = step; });
      updateValue.textContent = { latest: 'À jour', ready: 'Prête' }[result] || 'Échec';
      updateValue.classList.toggle('ok', result !== 'failed');
    } finally {
      checking = false;
      updateButton.removeAttribute('aria-busy');
      refreshUpdateRow();
    }
  });
  updateButton.append(updateValue);
  const session = currentSession();
  const diagnostic = [
    valueRow('Service worker (hors ligne)', ctx.swStatus()),
    updateRow,
    h('div', { class: 'row' },
      h('span', { class: 'row-body' }, h('span', { class: 'row-title' }, 'Dernière lecture'),
        direct && !direct.ok ? h('span', { class: 'row-sub' }, direct.message) : null),
      h('span', { class: 'row-value' + (direct && direct.ok ? ' ok' : '') },
        !direct ? 'Aucune depuis l’ouverture' : direct.ok ? direct.message : 'Échec')),
    valueRow('Hébergement de l’app', location.host),
    valueRow('Vignettes sur l’appareil', thumbsValue),
    h('button', { class: 'row link', type: 'button', onclick: exportDiagnostics },
      h('span', { class: 'row-body' }, h('span', { class: 'row-title' }, 'Exporter le diagnostic'),
        h('span', { class: 'row-sub' }, 'Copie un rapport JSON (versions, stockage, caches). Ni identifiant, ni mot de passe, ni nom de fichier.'))),
  ];


  /* ------------------------------------------------ cache, indexation, diagnostic (2.3) */

  const { db, profileKey } = self.DAV;
  const listingsValue = h('span', { class: 'row-value' }, '…');
  const thumbsCacheValue = h('span', { class: 'row-value' }, '…');
  const offlineValue = h('span', { class: 'row-value' }, '…');
  async function refreshCacheBreakdown() {
    const listings = await cachedListings(ctx.settings).catch(() => []);
    listingsValue.textContent = String(listings.length);
    thumbsCacheValue.textContent = String(await thumbCount().catch(() => 0));
    const profile = profileKey(ctx.settings);
    const done = ctx.dm.list().filter((r) => r.profile === profile && r.status === 'done');
    offlineValue.textContent = `${done.length} · ${fmtBytes(done.reduce((sum, r) => sum + (r.size || 0), 0))}`;
  }
  const cacheSection = h('div', { class: 'section' }, h('h2', { class: 'section-title' }, 'Cache'), h('div', { class: 'list' },
    valueRow('Listes de dossiers enregistrées', listingsValue),
    valueRow('Vignettes enregistrées', thumbsCacheValue),
    valueRow('Vidéos hors ligne', offlineValue)));

  // Indexation : toute la bibliothèque en une requête (PROPFIND Depth: infinity) si le serveur le
  // permet. kDrive ne répond qu'au premier niveau : les sous-dossiers sont alors parcourus un à un.
  const indexStatus = h('span', { class: 'row-sub', 'aria-live': 'polite' }, 'Parcourt tous les sous-dossiers pour que la recherche « Toute la bibliothèque » et la recherche rapide (⌘K) les connaissent.');
  const indexBar = h('i');
  const indexMeter = h('span', { class: 'meter thin', hidden: true }, indexBar);
  const indexButton = h('button', { class: 'chip-btn', type: 'button', onclick: () => (indexing ? stopIndex() : startIndex()) }, 'Indexer');
  let indexing = false;
  let indexStopped = false;
  let indexClosed = false;
  const stopIndex = () => { indexStopped = true; indexButton.disabled = true; };
  async function startIndex() {
    indexing = true;
    indexStopped = false;
    indexButton.textContent = 'Arrêter';
    indexMeter.hidden = false;
    const queue = [''];
    const seen = new Set(queue);
    let done = 0;
    let videos = 0;
    let errors = 0;
    try {
      indexStatus.textContent = 'Lecture de toute la bibliothèque…';
      indexBar.style.width = '5%';
      try {
        ({ folders: done, videos } = await fetchTree(ctx.settings));
        indexBar.style.width = '100%';
        queue.length = 0; // tout est indexé
      } catch (err) {
        if (err && (err.kind === 'auth' || err.kind === 'network')) { errors = -1; queue.length = 0; }
        // Sinon (requête trop lourde, refusée) : dossier par dossier.
      }
      while (queue.length && !indexStopped && !indexClosed) {
        const rel = queue.shift();
        try {
          const { items } = await fetchListing(ctx.settings, rel);
          for (const item of items) {
            if (item.isDir && !seen.has(item.rel) && item.rel !== ctx.appRel()) { seen.add(item.rel); queue.push(item.rel); }
            else if (item.kind === 'video') videos += 1;
          }
        } catch (err) {
          if (err && err.name === 'AbortError') break;
          errors += 1;
          if (err && (err.kind === 'auth' || err.kind === 'network')) { errors = -1; break; }
        }
        done += 1;
        indexStatus.textContent = `${done} dossier${done > 1 ? 's' : ''} indexé${done > 1 ? 's' : ''}, ${queue.length} restant${queue.length > 1 ? 's' : ''} · ${videos} vidéo${videos > 1 ? 's' : ''}`;
        indexBar.style.width = Math.round((100 * done) / Math.max(1, done + queue.length)) + '%';
      }
    } finally {
      indexing = false;
      indexButton.disabled = false;
      indexButton.textContent = 'Indexer';
      const summary = `${done} dossier${done > 1 ? 's' : ''} indexé${done > 1 ? 's' : ''}, ${videos} vidéo${videos > 1 ? 's' : ''}`;
      if (errors === -1) indexStatus.textContent = 'Indexation interrompue : kDrive injoignable ou connexion à refaire. ' + summary + '.';
      else if (indexStopped) indexStatus.textContent = 'Indexation arrêtée : ' + summary + '.';
      else indexStatus.textContent = 'Bibliothèque indexée : ' + summary + (errors ? ` (${errors} dossier${errors > 1 ? 's' : ''} illisible${errors > 1 ? 's' : ''})` : '') + '.';
      refreshCacheBreakdown();
    }
  }
  const indexSection = h('div', { class: 'section' }, h('h2', { class: 'section-title' }, 'Index de la bibliothèque'),
    h('div', { class: 'list' }, h('div', { class: 'row' },
      h('span', { class: 'row-body' }, h('span', { class: 'row-title' }, 'Indexer la bibliothèque'), indexStatus, indexMeter),
      indexButton)));

  async function buildDiagnostics() {
    const listings = await cachedListings(ctx.settings).catch(() => []);
    const profile = profileKey(ctx.settings);
    const downloads = ctx.dm.list().filter((r) => r.profile === profile);
    let estimate = null;
    let persisted = null;
    try { estimate = await navigator.storage.estimate(); } catch (_) { /* indisponible */ }
    try { persisted = await navigator.storage.persisted(); } catch (_) { /* indisponible */ }
    const updateError = await db.get('kv', 'sw-install-error').catch(() => null);
    const direct = lastDirect();
    const count = (status) => downloads.filter((r) => r.status === status).length;
    // Rapport construit champ par champ : aucun jeton, mot de passe ni réglage de connexion n'y entre.
    return {
      app: 'DAVidéo',
      generatedAt: new Date().toISOString(),
      serviceWorker: { version: await ctx.swVersion().catch(() => null), status: ctx.swStatus(), controlled: !!(navigator.serviceWorker && navigator.serviceWorker.controller) },
      lastUpdateError: updateError && updateError.message ? { version: updateError.version || null, message: String(updateError.message), at: updateError.at || null } : null,
      lastPlaybackSource: direct ? { direct: !!direct.ok, message: direct.message || null, at: direct.at || null } : null,
      account: { connected: connected(), service: session ? 'kDrive' : null },
      storage: { usage: estimate ? estimate.usage : null, quota: estimate ? estimate.quota : null, persisted },
      caches: {
        listings: listings.length,
        thumbnails: await thumbCount().catch(() => null),
        offlineDownloads: { done: count('done'), queued: count('queued'), downloading: count('downloading'), paused: count('paused'), error: count('error'), bytes: downloads.filter((r) => r.status === 'done').reduce((sum, r) => sum + (r.size || 0), 0) },
      },
      environment: { standalone: !!ctx.env.standalone, online: navigator.onLine !== false, userAgent: navigator.userAgent, language: navigator.language },
      preferences: { ...ctx.prefs },
    };
  }

  async function exportDiagnostics() {
    const report = JSON.stringify(await buildDiagnostics(), null, 2);
    try {
      await navigator.clipboard.writeText(report);
      toast('Diagnostic copié dans le presse-papiers.');
      return;
    } catch (_) { /* presse-papiers refusé : téléchargement */ }
    const url = URL.createObjectURL(new Blob([report], { type: 'application/json' }));
    const a = h('a', { href: url, download: 'davideo-diagnostic.json' });
    document.body.append(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 10000);
    toast('Diagnostic téléchargé.');
  }
  refreshCacheBreakdown();

  /* ---------------------------------------------------------------- apparence */

  // Automatique (système) / Clair (lavande et violet) / Nuit (bleu nuit et or).
  const theme = self.DAVTheme;
  const themeButtons = [['auto', 'Automatique'], ['light', 'Clair'], ['dark', 'Nuit']].map(([value, label]) =>
    h('button', { type: 'button', 'data-value': value, onclick: () => { theme.set(value); syncTheme(); } }, label));
  const syncTheme = () => {
    const current = theme ? theme.get() : 'auto';
    for (const b of themeButtons) b.setAttribute('aria-pressed', String(b.dataset.value === current));
  };
  syncTheme();
  const appearance = theme
    ? h('div', { class: 'section' }, h('h2', { class: 'section-title' }, 'Apparence'),
      h('div', { class: 'list theme-picker' },
        h('div', { class: 'segmented', role: 'group', 'aria-label': 'Apparence' }, themeButtons)),
      h('p', { class: 'footnote' }, 'Automatique suit le mode clair ou sombre de l’iPhone. Clair : lavande et violet. Nuit : bleu nuit et or.'))
    : null;

  /* ------------------------------------------------------------------ stockage */

  // Persistance (protection contre l'effacement automatique d'iOS) et espace.
  const persistValue = h('span', { class: 'row-value' }, '…');
  const usageValue = h('span', { class: 'row-value' }, '…');
  const persistButton = h('button', {
    class: 'row link', type: 'button', hidden: true,
    onclick: async () => {
      const granted = await ctx.requestPersistence();
      await refreshStorage();
      toast(granted ? 'Stockage persistant accordé.'
        : ctx.env.standalone ? 'Safari a refusé pour l’instant ; il réévalue la demande à chaque ouverture.'
          : 'Safari l’accorde surtout à l’app ouverte depuis l’écran d’accueil.');
    },
  }, h('span', { class: 'row-body' }, h('span', { class: 'row-title' }, 'Demander le stockage persistant')));
  const refreshStorage = () => ctx.storageInfo().then((st) => {
    persistValue.textContent = st.persisted === true ? 'Accordé' : st.persisted === false ? 'Non accordé' : 'Inconnu';
    persistValue.classList.toggle('ok', st.persisted === true);
    usageValue.textContent = st.quota ? `${fmtBytes(st.usage)} sur ~${fmtBytes(st.quota)}` : (st.usage ? fmtBytes(st.usage) : 'inconnu');
    persistButton.hidden = st.persisted === true || !st.canPersist;
  });
  refreshStorage();
  const durability = ctx.env.standalone
    ? 'App de l’écran d’accueil : elle a son propre stockage et son propre compteur d’utilisation. iOS ne supprime pas ses données tant que vous l’ouvrez de temps en temps ; avec le stockage persistant, elles sont aussi protégées du nettoyage automatique.'
    : 'Dans un onglet Safari, iOS efface les données du site (téléchargements compris) après 7 jours d’utilisation de Safari sans ouvrir DAVidéo. Installez l’app sur l’écran d’accueil (Partager › « Sur l’écran d’accueil ») et téléchargez depuis l’app installée : son stockage est séparé de Safari et n’est pas soumis à cette limite.';

  ctx.view.replaceChildren(h('section', { class: 'page settings' },
    navBar({ title: 'Réglages' }),
    h('div', { class: 'section' }, h('h2', { class: 'section-title' }, 'Compte kDrive'), account,
      h('p', { class: 'footnote' }, 'DAVidéo lit votre kDrive par WebDAV. Un mot de passe d’application se retire à tout moment dans les réglages de sécurité du compte Infomaniak, sans toucher au compte.')),
    hostingSection,
    h('div', { class: 'section' }, h('h2', { class: 'section-title' }, 'Lecture'), h('div', { class: 'list' },
      toggle('Lancer la lecture à l’ouverture', 'autoplay', 'Une vidéo démarre dès que vous l’ouvrez.'),
      toggle('Enchaîner l’épisode suivant', 'autoNext', 'Lance la vidéo suivante du dossier à la fin de la lecture.'),
      ctx.env.ios
        ? toggle('Lecture en plein écran', 'fullscreen', 'Sur iPhone, la vidéo passe en plein écran dès qu’elle démarre.')
        : toggle('Lecture en plein écran', 'desktopFullscreen', 'Une vidéo ouverte d’un clic démarre en plein écran. Échap pour en sortir.'),
      toggle('Reprendre la lecture', 'resume', 'Reprend une vidéo là où vous l’aviez laissée. Une vidéo vue repart du début.'),
      toggle('Vignettes', 'thumbs', 'Une image tirée de chaque vidéo (ou son affiche, « Film.jpg »), faite sur l’appareil puis gardée. La première fois, l’appareil lit un peu de chaque vidéo.')),
      h('p', { class: 'footnote' }, 'Lecture du fichier d’origine sur kDrive : même fichier, même qualité, rien n’est converti ni recompressé. Safari lit le MP4 et le MOV (H.264, HEVC « hvc1 »), pas le MKV.')),
    appearance,
    h('div', { class: 'section' }, h('h2', { class: 'section-title' }, 'Stockage hors ligne'), h('div', { class: 'list' },
      valueRow('Ouverte depuis', ctx.env.standalone ? 'Écran d’accueil' : 'Safari'),
      valueRow('Stockage persistant', persistValue),
      valueRow('Espace utilisé', usageValue),
      persistButton),
      h('p', { class: 'footnote' }, durability)),
    h('div', { class: 'section' }, h('h2', { class: 'section-title' }, 'Corbeille'), h('div', { class: 'list' },
      linkRow('Corbeille', 'Les éléments supprimés vont dans la corbeille de kDrive : l’ouvrir, ou vider l’ancienne corbeille de DAVidéo s’il en reste.', () => openTrash(ctx)))),
    cacheSection,
    indexSection,
    h('div', { class: 'section' }, h('h2', { class: 'section-title' }, 'Données'), h('div', { class: 'list' },
      linkRow('Vider le cache des dossiers et vignettes', 'Les vidéos téléchargées ne sont pas concernées.', async () => {
        await clearListingCache().catch(() => {});
        await clearThumbs().catch(() => {});
        await ctx.clearArtCache();
        thumbsValue.textContent = '0';
        toast('Listes de dossiers et vignettes effacées.');
      }))),
    h('div', { class: 'section' }, h('h2', { class: 'section-title' }, 'Application'), h('div', { class: 'list' },
      valueRow('Version', version),
      valueRow('Installée sur l’écran d’accueil', ctx.env.standalone ? 'Oui' : 'Non'),
      updateButton)),
    h('div', { class: 'section' }, h('h2', { class: 'section-title' }, 'Diagnostic'), h('div', { class: 'list' }, diagnostic)),
    h('p', { class: 'footnote' }, 'DAVidéo garde la connexion kDrive (e-mail et mot de passe) et vos téléchargements uniquement sur cet appareil.')));
  return () => { indexClosed = true; offSession(); };
}
