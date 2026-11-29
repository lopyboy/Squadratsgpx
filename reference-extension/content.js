// =====================================================================================
// content.js — Content Script (contexte ISOLATED)
// Rôle : injecter inject.js dans le contexte de la page (MAIN world) et faire le pont de
// messages avec le Service Worker (rendu des couches, lecture du centre de carte actuel).
// Note : le cookie "uid" vit sur le domaine squadrats.com (pas gpx.studio), il est donc lu
// directement dans background.js via l'API chrome.cookies, pas ici.
// =====================================================================================

(function () {
  // ---------------------------------------------------------------------
  // 1) Injection de inject.js dans le contexte principal de la page
  // ---------------------------------------------------------------------
  const script = document.createElement("script");
  script.src = chrome.runtime.getURL("inject.js");
  script.onload = function () {
    this.remove();
  };
  (document.head || document.documentElement).appendChild(script);

  // ---------------------------------------------------------------------
  // 2) Messages venant du background -> transmis à la page via postMessage
  // ---------------------------------------------------------------------
  const FORWARD_TO_PAGE = new Set(["SQUADRATS_DUO_RENDER", "SQUADRATS_DUO_TOGGLE"]);

  chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
    if (message?.type && FORWARD_TO_PAGE.has(message.type)) {
      window.postMessage(message, "*");
      return false;
    }

    // Demande du popup : "quel est le centre actuel de la carte ?"
    if (message?.type === "SQUADRATS_DUO_GET_CENTER") {
      function handler(event) {
        if (event.source !== window) return;
        if (event.data?.type === "SQUADRATS_DUO_CENTER_RESPONSE") {
          window.removeEventListener("message", handler);
          sendResponse(event.data.center);
        }
      }
      window.addEventListener("message", handler);
      window.postMessage({ type: "SQUADRATS_DUO_GET_CENTER" }, "*");
      return true; // réponse asynchrone
    }
  });

  // ---------------------------------------------------------------------
  // 3) Logs venant de la page (inject.js)
  // ---------------------------------------------------------------------
  window.addEventListener("message", (event) => {
    if (event.source !== window) return;
    if (event.data?.type === "SQUADRATS_DUO_LOG") {
      console.log("[Squadrats Duo Live]", event.data.payload);
    }
  });

  // ---------------------------------------------------------------------
  // 4) Au chargement, redemander le dernier état connu (utile après un F5)
  // ---------------------------------------------------------------------
  chrome.runtime.sendMessage({ type: "GET_LAST_PAYLOAD" }).then((payload) => {
    if (payload) window.postMessage(payload, "*");
  });
})();
