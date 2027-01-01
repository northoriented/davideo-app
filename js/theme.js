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

  function setThemeColor(color) {
    var old = document.querySelectorAll('meta[name="theme-color"]');
    if (old.length === 1 && old[0].getAttribute('content') === color && !old[0].hasAttribute('media')) return;
    var meta = document.createElement('meta');
    meta.setAttribute('name', 'theme-color');
    meta.setAttribute('content', color);
    var head = document.head || document.getElementsByTagName('head')[0];
    if (old.length) old[0].parentNode.insertBefore(meta, old[0]);
    else if (head) head.appendChild(meta);
    for (var i = 0; i < old.length; i++) old[i].parentNode.removeChild(old[i]);
  }

  function apply() {
    var choice = read();
    var scheme = resolve(choice);
    root.setAttribute('data-theme', scheme);
    root.setAttribute('data-theme-choice', choice);
    // Barre d'état (iPhone) et barre de titre (Mac) : une seule balise theme-color, à la couleur
    // du thème effectif. Elle est créée ici, avant le premier affichage, puis remplacée (et non
    // modifiée) à chaque changement : iOS ne suit pas les modifications d'une balise existante.
    setThemeColor(COLORS[scheme]);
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
