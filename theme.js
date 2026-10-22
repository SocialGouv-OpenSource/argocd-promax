/* Argo CD Pro Max — force le thème clair d'Argo CD (désactivable dans les options).
 * Exécuté à document_start, avant que l'app React lise ses préférences dans le localStorage.
 */
(() => {
  "use strict";

  const PREFS_KEY = "view-preferences"; // préférences d'affichage d'Argo CD (localStorage)
  try {
    const prefs = JSON.parse(localStorage.getItem(PREFS_KEY) || "{}");
    if (prefs.theme !== "light") {
      prefs.theme = "light";
      localStorage.setItem(PREFS_KEY, JSON.stringify(prefs));
    }
  } catch (e) {
    console.warn("[Argo CD Pro Max]", e);
  }
})();
