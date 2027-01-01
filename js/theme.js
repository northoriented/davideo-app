/*
 * DAVidéo — apparence (Automatique / Clair / Nuit), appliquée avant le premier affichage.
 * Script classique chargé dans <head> avant la feuille de style : aucun flash de couleur.
 * Choix conservé dans localStorage (« davideo3.theme ») ; exposé sur self.DAVTheme.
 */
(function () {
  'use strict';
  var KEY = 'davideo3.theme';
  var COLORS = { light: '#f8f6fe', dark: '#252947' }; // haut du fond de chaque thème
  var root = document.documentElement;
  var media = window.matchMedia ? window.matchMedia('(prefers-color-scheme: dark)') : null;
  var listeners = [];

  function read() {
    try {
      var v = localStorage.getItem(KEY);
      return v === 'light' || v === 'dark' ? v : 'auto';
    } catch (_) { return 'auto'; }
  }

  function resolve(choice) {
    if (choice === 'light' || choice === 'dark') return choice;
    return media && media.matches ? 'dark' : 'light';
  }

  function apply() {
    var choice = read();
    var scheme = resolve(choice);
    root.setAttribute('data-theme', scheme);
    root.setAttribute('data-theme-choice', choice);
    // Barre d'état / interface de Safari : une seule couleur, celle du thème effectif.
    var metas = document.querySelectorAll('meta[name="theme-color"]');
    for (var i = 0; i < metas.length; i++) {
      metas[i].setAttribute('content', COLORS[scheme]);
      metas[i].removeAttribute('media');
    }
    var cs = document.querySelector('meta[name="color-scheme"]');
    if (cs) cs.setAttribute('content', choice === 'auto' ? 'light dark' : scheme);
    for (var j = 0; j < listeners.length; j++) { try { listeners[j](scheme, choice); } catch (_) { /* ignoré */ } }
  }

  if (media) {
    var onChange = function () { if (read() === 'auto') apply(); };
    if (media.addEventListener) media.addEventListener('change', onChange);
    else if (media.addListener) media.addListener(onChange);
  }
  // Autre onglet / app installée qui change le réglage.
  window.addEventListener('storage', function (e) { if (e.key === KEY) apply(); });

  self.DAVTheme = {
    get: read,
    scheme: function () { return resolve(read()); },
    set: function (choice) {
      try {
        if (choice === 'light' || choice === 'dark') localStorage.setItem(KEY, choice);
        else localStorage.removeItem(KEY);
      } catch (_) { /* navigation privée : appliqué pour la session seulement */ }
      apply();
      if (!(choice === 'light' || choice === 'dark')) root.setAttribute('data-theme-choice', 'auto');
    },
    onChange: function (fn) { listeners.push(fn); },
  };

  apply();
})();
