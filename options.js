/* Argo CD Pro Max — page de réglages : lecture / écriture de la configuration dans chrome.storage.local */
"use strict";

const DEFAULT_HIDDEN = ["Project", "Labels", "Target Revision", "Namespace", "Created At", "Repository"];

// Exemple fictif : projet « shop » déployé en shop-dev, shop-preprod, shop-prod
const EXAMPLE_PROJECTS = {
  shop: {
    repo: "https://github.com/example-org/shop",
    services: {
      "": { name: "Boutique", hint: "Site public", icon: "monitor", group: "apps", order: 1 },
      admin: { name: "Back-office", hint: "Administration", icon: "shield", group: "apps", order: 2 },
      api: { name: "API", hint: "Backend", icon: "code", group: "api", order: 10 },
    },
    workloads: {
      web: { name: "Boutique", service: "", order: 1 },
      admin: { name: "Back-office", service: "admin", order: 2 },
      api: { name: "API", service: "api", order: 10 },
      worker: { name: "Tâches planifiées", hint: "Traitements en arrière-plan", icon: "clock", order: 20 },
    },
  },
};

const $ = (id) => document.getElementById(id);
const lines = (text) => text.split("\n").map((l) => l.trim()).filter(Boolean);

function setStatus(message, ok = true) {
  $("status").textContent = message;
  $("status").className = `status status--${ok ? "ok" : "ko"}`;
}

function fill(config = {}) {
  $("argoUrl").value = config.argoUrl || "";
  $("platformName").value = config.platformName || "";
  const grafana = config.grafana || {};
  $("exploreUrl").value = grafana.exploreUrl || "";
  $("datasourceUid").value = grafana.datasourceUid || "";
  $("namespaceLabel").value = grafana.namespaceLabel ?? "namespace";
  $("from").value = grafana.from || "now-2d";
  $("projects").value = config.projects && Object.keys(config.projects).length ? JSON.stringify(config.projects, null, 2) : "";
  $("gitlabHosts").value = (config.gitlabHosts || []).join("\n");
  $("forceLightTheme").checked = config.forceLightTheme !== false;
  $("blockExternalScripts").checked = config.blockExternalScripts !== false;
  const skins = config.skins || {};
  $("skinSidebar").checked = skins.sidebar !== false;
  $("skinButtons").checked = skins.buttons !== false;
  $("skinTree").checked = skins.resourceTree !== false;
  $("splashMs").value = (config.splashMs ?? 3000) / 1000;
  $("hiddenFields").value = (config.hiddenFields || DEFAULT_HIDDEN).join("\n");
}

function read() {
  const projectsText = $("projects").value.trim();
  let projects = {};
  if (projectsText) {
    projects = JSON.parse(projectsText); // erreur remontée à l'appelant
    if (typeof projects !== "object" || Array.isArray(projects)) throw new Error("Le JSON des projets doit être un objet.");
  }
  return {
    argoUrl: $("argoUrl").value.trim().replace(/\/+$/, ""),
    platformName: $("platformName").value.trim(),
    grafana: {
      exploreUrl: $("exploreUrl").value.trim(),
      datasourceUid: $("datasourceUid").value.trim(),
      namespaceLabel: $("namespaceLabel").value.trim(),
      from: $("from").value.trim() || "now-2d",
    },
    projects,
    gitlabHosts: lines($("gitlabHosts").value),
    forceLightTheme: $("forceLightTheme").checked,
    blockExternalScripts: $("blockExternalScripts").checked,
    skins: { sidebar: $("skinSidebar").checked, buttons: $("skinButtons").checked, resourceTree: $("skinTree").checked },
    splashMs: Math.round(Math.max(0, Number($("splashMs").value) || 0) * 1000),
    hiddenFields: lines($("hiddenFields").value),
  };
}

$("form").addEventListener("submit", async (e) => {
  e.preventDefault();
  let config;
  try {
    config = read();
    const url = new URL(config.argoUrl);
    if (url.protocol !== "https:") throw new Error("L'URL d'Argo CD doit être en https.");
    // Demande d'accès au site : doit rester la première action asynchrone (geste utilisateur)
    const granted = await chrome.permissions.request({ origins: [`${url.origin}/*`] });
    if (!granted) {
      setStatus("Accès au site refusé : l'extension ne pourra pas s'activer sur Argo CD.", false);
      return;
    }
  } catch (err) {
    setStatus(err instanceof SyntaxError ? `JSON des projets invalide : ${err.message}` : err.message || "URL invalide.", false);
    return;
  }
  await chrome.storage.local.set({ config });
  setStatus("Enregistré. Rechargez l'onglet Argo CD pour appliquer.");
});

$("example").addEventListener("click", () => {
  $("projects").value = JSON.stringify(EXAMPLE_PROJECTS, null, 2);
});

$("export").addEventListener("click", async () => {
  try {
    await navigator.clipboard.writeText(JSON.stringify(read(), null, 2));
    setStatus("Configuration copiée dans le presse-papiers.");
  } catch (err) {
    setStatus(err.message, false);
  }
});

$("importFile").addEventListener("change", async () => {
  const file = $("importFile").files[0];
  if (!file) return;
  try {
    fill(JSON.parse(await file.text()));
    setStatus("Configuration importée : vérifiez puis enregistrez.");
  } catch (err) {
    setStatus(`Fichier invalide : ${err.message}`, false);
  }
  $("importFile").value = "";
});

chrome.storage.local.get("config").then(({ config }) => fill(config));
