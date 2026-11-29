// =====================================================================================
// inject.js — Exécuté dans le contexte PRINCIPAL (MAIN world) de la page.
//
// gpx.studio est construit avec MapLibre GL JS (confirmé : dépôt GitHub gpxstudio/gpx.studio),
// et expose son instance de carte via `window._map` — confirmé par le code source réel de
// l'extension officielle Squadrats (gpx-studio.js) :
//   const findMap = () => { if (window._map) { squadrats.mapbox = window._map; return window._map; } }
//
// On utilise donc window._map en priorité. Les autres candidats restent en repli pour
// d'autres sites (ex: Garmin Connect, dont l'implémentation interne est inconnue).
//
// 🆕 Fonctionnalité "nouveaux carrés" : reproduit le principe des couches "new-squadrats" /
// "new-squadratinhos" de l'extension officielle (vues dans squadratsStyles.js), mais croisées
// avec les deux joueurs : quand un itinéraire est tracé sur la carte, on calcule quels carrés
// squadrats/squadratinhos il traverse et qui ne sont PAS déjà communs aux deux joueurs, avec le
// même code couleur (vert/bleu/rouge) que les carrés déjà acquis, en opacité plus marquée.
// =====================================================================================

(function () {
  // ---------------------------------------------------------------------
  // Carrés déjà acquis (couches existantes)
  // ---------------------------------------------------------------------
  const SOURCE_IDS = {
    intersection: "squadrats-duo-intersection",
    onlyA: "squadrats-duo-onlyA",
    onlyB: "squadrats-duo-onlyB"
  };

  const DEFAULT_COLORS = {
    intersection: { fill: "#22c55e", line: "#0a8a3c" }, // vert = commun
    onlyA: { fill: "#3b82f6", line: "#1d4ed8" },         // bleu = Joueur 1 seul
    onlyB: { fill: "#ef4444", line: "#b91c1c" }          // rouge = Joueur 2 seul
  };
  let currentColors = DEFAULT_COLORS;
  let currentNames = { a: "Joueur 1", b: "Joueur 2" };

  const LINE_WIDTHS = ["match", ["get", "layerName"],
    "squadrats", 2,
    "yard", 2.5,
    "squadratinhos", 1,
    "yardinho", 1,
    1
  ];

  // ---------------------------------------------------------------------
  // 🆕 Carrés "nouveaux" (apportés par l'itinéraire en cours de tracé)
  // ---------------------------------------------------------------------
  // newBoth   : carré que NI l'un NI l'autre n'a -> gagné par les deux si la route est faite
  // newOnlyA  : le Joueur 2 l'a déjà, pas le Joueur 1 -> nouveau pour le Joueur 1 seulement
  // newOnlyB  : le Joueur 1 l'a déjà, pas le Joueur 2 -> nouveau pour le Joueur 2 seulement
  const SOURCE_IDS_NEW = {
    newBoth: "squadrats-duo-new-both",
    newOnlyA: "squadrats-duo-new-onlyA",
    newOnlyB: "squadrats-duo-new-onlyB"
  };

  // Même teintes que COLORS, simplement réutilisées avec une opacité plus forte (voir ensureNewLayer)
  const NEW_COLOR_KEY = { newBoth: "intersection", newOnlyA: "onlyA", newOnlyB: "onlyB" };

  // Seuls squadrats (z14) et squadratinhos (z17) ont un équivalent "nouveau" dans l'extension
  // officielle (pas de "new-yard"/"new-yardinho" dans squadratsStyles.js) : on fait pareil.
  const ROUTE_LAYER_ZOOMS = { squadrats: 14, squadratinhos: 17 };

  let cachedMap = null;
  const hiddenLayerNames = {}; // { squadrats: true } => masqué (couches acquises ET nouvelles)

  // -------------------------------------------------------------------
  // Détection de la carte
  // -------------------------------------------------------------------
  function isMapLibreLike(obj) {
    return (
      obj &&
      typeof obj === "object" &&
      typeof obj.addSource === "function" &&
      typeof obj.addLayer === "function" &&
      typeof obj.getStyle === "function"
    );
  }

  function findMap() {
    if (cachedMap) return cachedMap;

    // 🔧 window._map : confirmé pour gpx.studio. Pour d'autres sites (Garmin Connect...),
    // il faudra probablement ajuster / utiliser SQUADRATS_DUO_SET_MAP manuellement.
    const candidates = [window._map, window.map, window.mapInstance];
    for (const c of candidates) {
      if (isMapLibreLike(c)) {
        cachedMap = c;
        return cachedMap;
      }
    }
    return null;
  }

  // Point d'entrée manuel si l'auto-détection échoue (à taper dans la console DevTools) :
  //   window.SQUADRATS_DUO_SET_MAP(map)
  window.SQUADRATS_DUO_SET_MAP = function (map) {
    cachedMap = map;
    console.log("[Squadrats Duo Live] Carte définie manuellement :", map);
    if (window.__squadratsDuoLastPayload) render(window.__squadratsDuoLastPayload);
  };

  // -------------------------------------------------------------------
  // Maths Slippy Map (mêmes formules que background.js, dupliquées ici car
  // inject.js tourne dans un contexte totalement séparé, sans import possible)
  // -------------------------------------------------------------------
  function tileXToLon(x, zoom) {
    return (x / Math.pow(2, zoom)) * 360 - 180;
  }
  function tileYToLat(y, zoom) {
    const n = Math.PI - (2 * Math.PI * y) / Math.pow(2, zoom);
    return (180 / Math.PI) * Math.atan(0.5 * (Math.exp(n) - Math.exp(-n)));
  }
  function lonLatToKey(lon, lat, zoom) {
    const n = Math.pow(2, zoom);
    const x = Math.floor(((lon + 180) / 360) * n);
    const latRad = (lat * Math.PI) / 180;
    const y = Math.floor(
      ((1 - Math.log(Math.tan(latRad) + 1 / Math.cos(latRad)) / Math.PI) / 2) * n
    );
    return `${x}-${y}`;
  }
  function keyToSquareRing(key, zoom) {
    const [x, y] = key.split("-").map(Number);
    const west = tileXToLon(x, zoom);
    const east = tileXToLon(x + 1, zoom);
    const north = tileYToLat(y, zoom);
    const south = tileYToLat(y + 1, zoom);
    return [[west, north], [east, north], [east, south], [west, south], [west, north]];
  }
  function haversineMeters([lon1, lat1], [lon2, lat2]) {
    const R = 6371000;
    const toRad = (d) => (d * Math.PI) / 180;
    const dLat = toRad(lat2 - lat1);
    const dLon = toRad(lon2 - lon1);
    const a =
      Math.sin(dLat / 2) ** 2 +
      Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.sin(dLon / 2) ** 2;
    return 2 * R * Math.asin(Math.sqrt(a));
  }

  // -------------------------------------------------------------------
  // Ajout / mise à jour des couches MapLibre GL (carrés déjà acquis)
  // -------------------------------------------------------------------
  function ensureLayer(map, category) {
    const sourceId = SOURCE_IDS[category];
    const { fill, line } = currentColors[category];

    if (!map.getSource(sourceId)) {
      map.addSource(sourceId, {
        type: "geojson",
        data: { type: "FeatureCollection", features: [] }
      });

      map.addLayer({
        id: `${sourceId}-fill`,
        type: "fill",
        source: sourceId,
        paint: { "fill-color": fill, "fill-opacity": 0.4 }
      });

      map.addLayer({
        id: `${sourceId}-line`,
        type: "line",
        source: sourceId,
        paint: { "line-color": line, "line-width": LINE_WIDTHS }
      });
    } else {
      // La couche existe déjà (rafraîchissement) : on se contente de resynchroniser la couleur,
      // au cas où l'utilisateur l'a changée dans le popup.
      map.setPaintProperty(`${sourceId}-fill`, "fill-color", fill);
      map.setPaintProperty(`${sourceId}-line`, "line-color", line);
    }
  }

  // 🆕 Couches "nouveaux carrés" : mêmes couleurs, opacité plus marquée, sans se substituer
  // aux couches de carrés déjà acquis (elles sont juste ajoutées par-dessus).
  function ensureNewLayer(map, category) {
    const sourceId = SOURCE_IDS_NEW[category];
    const colorKey = NEW_COLOR_KEY[category];
    const { fill, line } = currentColors[colorKey];

    if (!map.getSource(sourceId)) {
      map.addSource(sourceId, {
        type: "geojson",
        data: { type: "FeatureCollection", features: [] }
      });

      map.addLayer({
        id: `${sourceId}-fill`,
        type: "fill",
        source: sourceId,
        paint: { "fill-color": fill, "fill-opacity": 0.75 }
      });

      map.addLayer({
        id: `${sourceId}-line`,
        type: "line",
        source: sourceId,
        paint: { "line-color": line, "line-width": LINE_WIDTHS }
      });
    } else {
      map.setPaintProperty(`${sourceId}-fill`, "fill-color", fill);
      map.setPaintProperty(`${sourceId}-line`, "line-color", line);
    }
  }

  function applyLayerFilter(map) {
    const hidden = Object.keys(hiddenLayerNames).filter((k) => hiddenLayerNames[k]);
    const filter = hidden.length
      ? ["!", ["in", ["get", "layerName"], ["literal", hidden]]]
      : null;

    const allSourceIds = { ...SOURCE_IDS, ...SOURCE_IDS_NEW };
    for (const key of Object.keys(allSourceIds)) {
      const sourceId = allSourceIds[key];
      if (!map.getLayer(`${sourceId}-fill`)) continue;
      map.setFilter(`${sourceId}-fill`, filter);
      map.setFilter(`${sourceId}-line`, filter);
    }
  }

  function applyRender(map, payload) {
    currentColors = payload.colors || DEFAULT_COLORS;
    currentNames = payload.names || currentNames;

    for (const category of Object.keys(SOURCE_IDS)) {
      ensureLayer(map, category);
      map.getSource(SOURCE_IDS[category]).setData(payload.categories[category]);
    }
    applyLayerFilter(map);
    attachRouteWatcher(map);

    const c = payload.counts;
    console.log(
      "[Squadrats Duo Live] Rendu : " +
        `squadrats ${c.squadrats.intersection}/${c.squadrats.onlyA}/${c.squadrats.onlyB}, ` +
        `squadratinhos ${c.squadratinhos.intersection}/${c.squadratinhos.onlyA}/${c.squadratinhos.onlyB} ` +
        `(commun/${currentNames.a}/${currentNames.b})`
    );
  }

  function render(payload) {
    window.__squadratsDuoLastPayload = payload;

    const map = findMap();
    if (!map) {
      console.warn(
        "[Squadrats Duo Live] Carte introuvable (window._map absent). " +
          "Si vous n'êtes pas sur gpx.studio/app, ou si l'implémentation a changé, ouvrez la " +
          "console et appelez window.SQUADRATS_DUO_SET_MAP(votreCarte) manuellement."
      );
      return;
    }

    if (typeof map.isStyleLoaded === "function" && !map.isStyleLoaded()) {
      map.once("idle", () => applyRender(map, payload));
    } else {
      applyRender(map, payload);
    }
  }

  function toggleLayerName(layerName, visible) {
    hiddenLayerNames[layerName] = !visible;
    const map = findMap();
    if (map) applyLayerFilter(map);
  }

  // ---------------------------------------------------------------------
  // 🆕 Lecture de l'itinéraire en cours de tracé directement depuis la carte
  // ---------------------------------------------------------------------
  // ✅ Confirmé en lisant le vrai code de l'extension officielle (squadrats.js, cas
  // "gpx-studio" === routeApp) : gpx.studio nomme ses SOURCES "gpx-0", "gpx-1", ... — c'est
  // l'ID DE SOURCE qu'il faut filtrer (Object.entries(map.getStyle().sources), sourceId
  // startsWith "gpx-"), pas l'ID des calques comme on le faisait avant (un calque peut avoir
  // un nom différent de sa source). Et la donnée à lire est `source.data` telle que sérialisée
  // dans map.getStyle() (le JSON de style), pas map.getSource(id)._data — l'officiel utilise
  // exactement `a.data.features` où `a` est l'entrée de `getStyle().sources`.
  function collectLineStrings(geometry, out) {
    if (!geometry) return;
    if (geometry.type === "LineString") out.push(geometry.coordinates);
    else if (geometry.type === "MultiLineString") geometry.coordinates.forEach((c) => out.push(c));
    else if (geometry.type === "GeometryCollection") geometry.geometries.forEach((g) => collectLineStrings(g, out));
  }

  function extractRouteLines(map) {
    const style = map.getStyle && map.getStyle();
    if (!style || !style.sources) return [];

    const lines = [];
    for (const [sourceId, source] of Object.entries(style.sources)) {
      if (!sourceId.startsWith("gpx-")) continue;

      // Priorité à la donnée sérialisée du style (= comportement de l'extension officielle).
      // Repli sur la propriété interne _data de la source vivante si le style n'a pas encore
      // été ré-sérialisé (ex: juste après un setData()) — non documenté mais stable en pratique.
      let raw = source && source.data;
      if (!raw) {
        const liveSource = map.getSource(sourceId);
        raw = liveSource && liveSource._data;
      }
      if (!raw) continue;

      if (raw.type === "FeatureCollection") {
        raw.features.forEach((f) => collectLineStrings(f.geometry, lines));
      } else if (raw.type === "Feature") {
        collectLineStrings(raw.geometry, lines);
      } else {
        collectLineStrings(raw, lines);
      }
    }
    return lines;
  }

  // Convertit les lignes de l'itinéraire en ensemble de clés "x-y" à un zoom donné, en
  // ré-échantillonnant chaque segment pour ne pas manquer une case traversée en diagonale.
  function routeKeysForZoom(lines, zoom) {
    const stepMeters = zoom >= 17 ? 40 : 300; // plus fin pour les squadratinhos (cases ~200m)
    const keys = new Set();

    for (const line of lines) {
      for (let i = 0; i < line.length; i++) {
        const [lon, lat] = line[i];
        keys.add(lonLatToKey(lon, lat, zoom));
        if (i === 0) continue;

        const [lon1, lat1] = line[i - 1];
        const [lon2, lat2] = line[i];
        const dist = haversineMeters([lon1, lat1], [lon2, lat2]);
        const steps = Math.ceil(dist / stepMeters);
        for (let s = 1; s < steps; s++) {
          const t = s / steps;
          keys.add(lonLatToKey(lon1 + (lon2 - lon1) * t, lat1 + (lat2 - lat1) * t, zoom));
        }
      }
    }
    return keys;
  }

  function computeNewSquaresCategories(map) {
    const rawSets = window.__squadratsDuoLastPayload?.rawSets;
    if (!rawSets) return null;

    const lines = extractRouteLines(map);
    const out = { newBoth: [], newOnlyA: [], newOnlyB: [] };
    if (!lines.length) return out; // pas d'itinéraire tracé -> tout vide, c'est normal

    for (const layerName of Object.keys(ROUTE_LAYER_ZOOMS)) {
      const zoom = ROUTE_LAYER_ZOOMS[layerName];
      const routeKeys = routeKeysForZoom(lines, zoom);
      if (!routeKeys.size) continue;

      const setA = new Set(rawSets[layerName]?.a || []);
      const setB = new Set(rawSets[layerName]?.b || []);

      for (const key of routeKeys) {
        const hasA = setA.has(key);
        const hasB = setB.has(key);
        if (hasA && hasB) continue; // déjà commun aux deux : rien de "nouveau" à signaler

        const category = !hasA && !hasB ? "newBoth" : hasA ? "newOnlyB" : "newOnlyA";
        out[category].push({
          type: "Feature",
          properties: { layerName, category },
          geometry: { type: "Polygon", coordinates: [keyToSquareRing(key, zoom)] }
        });
      }
    }

    return out;
  }

  let newSquaresDebounceTimer = null;
  function scheduleNewSquaresUpdate() {
    clearTimeout(newSquaresDebounceTimer);
    newSquaresDebounceTimer = setTimeout(updateNewSquaresLayers, 400);
  }

  function updateNewSquaresLayers() {
    const map = findMap();
    if (!map) return;
    const result = computeNewSquaresCategories(map);
    if (!result) return;

    for (const category of Object.keys(SOURCE_IDS_NEW)) {
      ensureNewLayer(map, category);
      map.getSource(SOURCE_IDS_NEW[category]).setData({
        type: "FeatureCollection",
        features: result[category]
      });
    }
    applyLayerFilter(map);
  }

  // Rappel manuel utile pour déboguer depuis la console DevTools :
  //   window.SQUADRATS_DUO_REFRESH_ROUTE()
  window.SQUADRATS_DUO_REFRESH_ROUTE = updateNewSquaresLayers;

  // Diagnostic : liste toutes les sources de la carte, celles détectées comme itinéraire
  // ("gpx-*"), et les segments de ligne effectivement extraits. À taper dans la console :
  //   window.SQUADRATS_DUO_DEBUG_ROUTE()
  window.SQUADRATS_DUO_DEBUG_ROUTE = function () {
    const map = findMap();
    if (!map) {
      console.warn("[Squadrats Duo Live] Pas de carte détectée.");
      return null;
    }
    const style = map.getStyle && map.getStyle();
    const allSourceIds = style ? Object.keys(style.sources) : [];
    const gpxSourceIds = allSourceIds.filter((id) => id.startsWith("gpx-"));
    const lines = extractRouteLines(map);
    console.log("[Squadrats Duo Live] Toutes les sources de la carte :", allSourceIds);
    console.log("[Squadrats Duo Live] Sources itinéraire détectées (gpx-*) :", gpxSourceIds);
    console.log(`[Squadrats Duo Live] Segments de ligne extraits : ${lines.length}`, lines);
    if (!window.__squadratsDuoLastPayload?.rawSets) {
      console.warn("[Squadrats Duo Live] Pas encore de rawSets reçu du background — le calcul des nouveaux carrés attendra le prochain rafraîchissement.");
    }
    return { allSourceIds, gpxSourceIds, lines };
  };

  function attachRouteWatcher(map) {
    if (map.__squadratsDuoRouteWatcherAttached) return;
    map.__squadratsDuoRouteWatcherAttached = true;

    // ✅ Aligné sur l'extension officielle : elle écoute l'évènement global "data" de la carte
    // (map.on("data", ...)), pas seulement "sourcedata" filtré par un ID de calque "gpx-N". Elle
    // ignore juste ses propres sources ("squadrats*"). On fait pareil avec notre préfixe
    // "squadrats-duo" : plus robuste, car gpx.studio peut aussi déclencher un rechargement de
    // style complet (import GPX, changement de fond de carte...) sans "sourcedata" par tuile.
    // Le debounce (400ms) absorbe le volume d'évènements "data" que ça peut déclencher.
    map.on("data", (e) => {
      if (e && e.sourceId && e.sourceId.startsWith("squadrats-duo")) return;
      scheduleNewSquaresUpdate();
    });

    scheduleNewSquaresUpdate(); // au cas où un itinéraire est déjà tracé au moment du rendu
  }

  // -------------------------------------------------------------------
  // Réception des messages venant de content.js
  // -------------------------------------------------------------------
  window.addEventListener("message", (event) => {
    if (event.source !== window) return;
    const data = event.data;
    if (!data || !data.type) return;

    if (data.type === "SQUADRATS_DUO_RENDER") render(data);
    if (data.type === "SQUADRATS_DUO_TOGGLE") toggleLayerName(data.layer, data.visible);

    if (data.type === "SQUADRATS_DUO_GET_CENTER") {
      const map = findMap();
      let center = null;
      if (map && typeof map.getCenter === "function") {
        const c = map.getCenter();
        center = { lat: c.lat, lon: c.lng };
      }
      window.postMessage({ type: "SQUADRATS_DUO_CENTER_RESPONSE", center }, "*");
    }
  });

  window.postMessage({ type: "SQUADRATS_DUO_LOG", payload: "inject.js prêt, en attente des données..." }, "*");
})();
