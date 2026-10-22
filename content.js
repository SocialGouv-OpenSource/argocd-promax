/* Argo CD Pro Max — content script
 * Console de supervision au-dessus de la liste des applications, enrichissement des tuiles et de la page détail.
 * Règle : on ne modifie jamais les nœuds React, on ajoute seulement des classes et des frères.
 * Tout ce qui est propre à une organisation (projets, dépôts, Grafana…) vient de la page d'options
 * (chrome.storage.local) : aucun nom d'hôte ni identifiant n'est codé en dur.
 */
(async () => {
  "use strict";

  // ---------------------------------------------------------------------------
  // Configuration (page d'options). Valeurs par défaut neutres.
  // ---------------------------------------------------------------------------
  const DEFAULT_CONFIG = {
    platformName: "",
    // Champs masqués sur les tuiles ArgoCD (libellé affiché, sans les « : »)
    hiddenFields: ["Project", "Labels", "Target Revision", "Namespace", "Created At", "Repository"],
    // Services communs à tous les projets. Clé = 1er segment du hostname sans le suffixe « -<path> »
    // ("" = hostname racine). order = tri, group = catégorie (apps, api, tools, other), icon = icône.
    services: {
      "": { name: "Application", icon: "monitor", group: "apps", order: 1 },
      api: { name: "API", hint: "Backend", icon: "code", group: "api", order: 10 },
      mailpit: { name: "Mailpit", hint: "Boîte mail de test", icon: "mail", group: "tools", order: 20 },
      metabase: { name: "Metabase", hint: "Tableaux de bord et requêtes", icon: "database", group: "tools", order: 21 },
    },
    // Par projet (base du path : « shop » pour shop-dev, shop-prod…) : { services, workloads, repo }
    projects: {},
    // Instances GitLab dont le nom d'hôte ne contient pas « gitlab » (liens /-/commit/, /-/tags/)
    gitlabHosts: [],
    // Logs : Grafana Logs Drilldown (Loki). Sans exploreUrl, pas de liens de logs.
    grafana: { exploreUrl: "", datasourceUid: "", namespaceLabel: "namespace", from: "now-2d", prettify: true, wrap: true },
    // Écran d'accueil (ms, 0 = désactivé)
    splashMs: 3000,
    // Habillage de l'interface ArgoCD native
    skins: { sidebar: true, buttons: true, resourceTree: true },
  };

  async function loadConfig() {
    let stored = {};
    try {
      stored = (await chrome.storage.local.get("config")).config || {};
    } catch {
      stored = globalThis.__ACP_CONFIG__ || {}; // banc de prévisualisation (dev/)
    }
    return {
      ...DEFAULT_CONFIG,
      ...stored,
      services: { ...DEFAULT_CONFIG.services, ...stored.services },
      grafana: { ...DEFAULT_CONFIG.grafana, ...stored.grafana },
      skins: { ...DEFAULT_CONFIG.skins, ...stored.skins },
    };
  }

  const CONFIG = await loadConfig();
  const projectsConf = Object.entries(CONFIG.projects || {});

  const HIDDEN_FIELDS = CONFIG.hiddenFields || [];
  const COMMON_SERVICES = CONFIG.services;
  const PROJECT_SERVICES = Object.fromEntries(projectsConf.map(([k, p]) => [k, p.services || {}]));
  // Workloads (= service_name dans Loki) : service = clé du service exposé auquel rattacher les logs
  const PROJECT_WORKLOADS = Object.fromEntries(projectsConf.map(([k, p]) => [k, p.workloads || {}]));
  // Dépôt de code : relie le tag d'image (v1.2.3 / sha-…) au commit ou à la release
  const PROJECT_REPOS = Object.fromEntries(projectsConf.filter(([, p]) => p.repo).map(([k, p]) => [k, p.repo]));
  const GITLAB_HOSTS = CONFIG.gitlabHosts || [];
  const GRAFANA = {
    base: (CONFIG.grafana.exploreUrl || "").replace(/\/+$/, ""),
    datasource: CONFIG.grafana.datasourceUid || "",
    from: CONFIG.grafana.from || "now-2d",
    namespaceLabel: CONFIG.grafana.namespaceLabel ?? "namespace",
    prettify: CONFIG.grafana.prettify !== false,
    wrap: CONFIG.grafana.wrap !== false,
  };
  const LOG_KINDS = ["Deployment", "StatefulSet", "CronJob"];
  const SKIN_NATIVE_SIDEBAR = CONFIG.skins.sidebar !== false;
  const SKIN_NATIVE_BUTTONS = CONFIG.skins.buttons !== false;
  const SKIN_RESOURCE_TREE = CONFIG.skins.resourceTree !== false;
  const SPLASH_MS = Math.max(0, Number(CONFIG.splashMs) || 0);
  const PLATFORM = CONFIG.platformName || "";

  // Supervision : données rechargées au plus toutes les 30 s tant que l'onglet est visible
  const CACHE_TTL_MS = 30_000;
  const AUTO_REFRESH_MS = 15_000;
  const COPY_FEEDBACK_MS = 1200;
  const QE_RE = /^qe-applications-list-[^_]+_/;
  const LIST_CLASS_RE = /^applications-list-(.+)$/;
  const HIDDEN_SET = new Set(HIDDEN_FIELDS.map((f) => f.toLowerCase()));

  // ---------------------------------------------------------------------------
  // Données : GET /api/v1/applications (same-origin, cookie de session), cache 60 s
  // ---------------------------------------------------------------------------
  const state = { apps: null, error: null, fetchedAt: 0, pending: null };

  function extractPath(app) {
    const spec = app.spec || {};
    return spec.source?.path || spec.sources?.[0]?.path || "";
  }

  async function loadApps() {
    try {
      const res = await fetch("/api/v1/applications", {
        credentials: "same-origin",
        headers: { Accept: "application/json" },
      });
      if (!res.ok) throw new Error(`HTTP ${res.status} sur /api/v1/applications`);
      const data = await res.json();
      const map = new Map();
      for (const app of data.items || []) {
        const name = app.metadata?.name;
        if (!name) continue;
        const history = app.status?.history || [];
        const lastDeploy = history[history.length - 1];
        map.set(name, {
          name,
          namespace: app.metadata.namespace || "",
          path: extractPath(app),
          urls: [...new Set(app.status?.summary?.externalURLs || [])],
          health: app.status?.health?.status || "",
          sync: app.status?.sync?.status || "",
          deployedAt: Date.parse(lastDeploy?.deployedAt || app.status?.operationState?.finishedAt || "") || 0,
          revision: lastDeploy?.revision || app.status?.sync?.revision || "",
          ...deployInfo(app, lastDeploy),
          ...monitoringInfo(app),
          workloads: (app.status?.resources || [])
            .filter((r) => LOG_KINDS.includes(r.kind) && r.name)
            .map((r) => ({ name: r.name, namespace: r.namespace || app.spec?.destination?.namespace || "" })),
        });
      }
      state.apps = map;
      state.error = null;
      state.loadedAt = Date.now();
    } catch (e) {
      state.error = e;
      console.warn("[Argo CD Pro Max]", e);
    } finally {
      state.fetchedAt = Date.now();
      state.pending = null;
      scheduleRender();
    }
  }

  function ensureFresh() {
    // Premier chargement toujours ; ensuite, pas de rafraîchissement tant que l'onglet est caché
    if (state.pending || (document.hidden && state.fetchedAt)) return;
    if (Date.now() - state.fetchedAt > CACHE_TTL_MS) state.pending = loadApps();
  }

  // ---------------------------------------------------------------------------
  // URLs → entrées affichables
  // ---------------------------------------------------------------------------
  function capitalize(s) {
    return s ? s.charAt(0).toUpperCase() + s.slice(1) : s;
  }

  // admin-shop-dev (path shop-dev) → "admin" ; shop-dev → "" ; mon-shop (path shop-prod) → "mon"
  function serviceKey(url, path) {
    const first = url.hostname.split(".")[0];
    for (const p of [path, envOf(path)?.base]) {
      if (!p) continue;
      if (first === p) return "";
      if (first.endsWith("-" + p)) return first.slice(0, -(p.length + 1));
    }
    return first;
  }

  function serviceFor(key, path) {
    const project = envOf(path)?.base || path;
    return PROJECT_SERVICES[project]?.[key] || COMMON_SERVICES[key] || null;
  }

  // Version = tag d'image le plus fréquent (hors « latest ») et une image qui le porte
  function mainImage(images) {
    const counts = new Map();
    for (const image of images) {
      const ref = image.split("@")[0];
      const i = ref.lastIndexOf(":");
      if (i <= ref.lastIndexOf("/")) continue;
      const tag = ref.slice(i + 1);
      if (tag === "latest") continue;
      const entry = counts.get(tag) || { n: 0, image: ref };
      entry.n++;
      counts.set(tag, entry);
    }
    let best = "";
    for (const [tag, { n }] of counts) if (n > (counts.get(best)?.n || 0)) best = tag;
    const sha = /^(sha-)?([0-9a-f]{40})$/i.exec(best);
    return { tag: sha ? (sha[1] || "") + sha[2].slice(0, 7) : best, fullTag: best, image: counts.get(best)?.image || "" };
  }

  // Labels / annotations de l'app qui portent une info Git (branche, commit, PR…)
  const GIT_META_RE = /git|commit|sha|branch|revision|pull|merge|\bref\b/i;
  const IGNORED_META_RE = /^(argocd\.argoproj\.io|kubectl\.kubernetes\.io)\//;

  function gitMetadata(metadata = {}) {
    return Object.entries({ ...metadata.labels, ...metadata.annotations })
      .filter(([key, value]) => GIT_META_RE.test(key) && !IGNORED_META_RE.test(key) && value && String(value).length < 200)
      .slice(0, 8);
  }

  // Informations de déploiement : tag, dépôt suivi, auteur, historique
  function deployInfo(app, lastDeploy) {
    const image = mainImage(app.status?.summary?.images || []);
    const source = app.spec?.source || app.spec?.sources?.[0] || {};
    const initiatedBy = app.status?.operationState?.operation?.initiatedBy || {};
    return {
      version: image.tag,
      versionFull: image.fullTag,
      versionImage: image.image,
      repoURL: lastDeploy?.source?.repoURL || source.repoURL || "",
      targetRevision: source.targetRevision || "",
      initiatedBy: initiatedBy.automated ? "Synchronisation automatique" : initiatedBy.username || "",
      history: (app.status?.history || [])
        .slice(-6)
        .reverse()
        .map((h) => ({ at: Date.parse(h.deployedAt || "") || 0, revision: h.revision || "" })),
      gitMeta: gitMetadata(app.metadata),
    };
  }

  // Liens vers les dépôts (GitHub ou GitLab) : commit du dépôt suivi par ArgoCD, tag d'image du dépôt de code
  // git@host:groupe/projet.git, https://host/groupe/projet.git → https://host/groupe/projet
  function repoWebUrl(url) {
    if (!url) return "";
    let m = /^git@([^:]+):(.+?)(?:\.git)?\/?$/.exec(url);
    if (m) return `https://${m[1]}/${m[2]}`;
    m = /^(?:https?|ssh):\/\/(?:[^@/]+@)?([^/:]+)(?::\d+)?\/(.+?)(?:\.git)?\/?$/.exec(url);
    return m ? `https://${m[1]}/${m[2]}` : "";
  }

  function isGitlab(webUrl) {
    try {
      const { host } = new URL(webUrl);
      return /gitlab/i.test(host) || GITLAB_HOSTS.includes(host);
    } catch {
      return false;
    }
  }

  function repoLabel(webUrl) {
    try {
      const { host, pathname } = new URL(webUrl);
      const name = isGitlab(webUrl) ? "GitLab" : host === "github.com" ? "GitHub" : host;
      return `${name} · ${pathname.slice(1)}`;
    } catch {
      return webUrl;
    }
  }

  function commitLink(webUrl, sha) {
    if (!webUrl || !/^[0-9a-f]{7,40}$/i.test(sha || "")) return "";
    return `${webUrl}${isGitlab(webUrl) ? "/-/commit/" : "/commit/"}${sha}`;
  }

  // Dépôt de code déduit de l'image : ghcr.io/org/repo/… ou registry.gitlab.xxx/groupe/projet/…
  function repoFromImage(image) {
    let m = /^ghcr\.io\/([^/]+)\/([^/:@]+)/i.exec(image || "");
    if (m) return `https://github.com/${m[1]}/${m[2]}`;
    m = /^registry\.([^/]*gitlab[^/]*)\/([^/]+\/[^/:@]+)/i.exec(image || "");
    return m ? `https://${m[1]}/${m[2]}` : "";
  }

  function codeRepo(app) {
    return PROJECT_REPOS[envOf(app.path)?.base || app.path] || repoFromImage(app.versionImage);
  }

  // Commit du dépôt suivi par ArgoCD (manifestes)
  function commitUrl(app, sha) {
    return commitLink(repoWebUrl(app.repoURL), sha);
  }

  // Tag d'image : sha-<commit> → commit du code ; v1.2.3 → release / tag
  function tagUrl(app) {
    const repo = codeRepo(app);
    if (!repo || !app.versionFull) return "";
    const sha = /^(?:sha-)?([0-9a-f]{7,40})$/i.exec(app.versionFull);
    if (sha) return commitLink(repo, sha[1]);
    return `${repo}${isGitlab(repo) ? "/-/tags/" : "/releases/tag/"}${encodeURIComponent(app.versionFull)}`;
  }

  // ---------------------------------------------------------------------------
  // Supervision : état d'un environnement et de ses ressources
  // ---------------------------------------------------------------------------
  function monitoringInfo(app) {
    const op = app.status?.operationState || {};
    return {
      operationPhase: op.phase || "",
      operationMessage: op.message || "",
      operationFinishedAt: Date.parse(op.finishedAt || "") || 0,
      conditions: (app.status?.conditions || []).map((c) => ({ type: c.type || "", message: c.message || "" })),
      unhealthy: (app.status?.resources || [])
        .filter((r) => r.health?.status && r.health.status !== "Healthy")
        .map((r) => ({ kind: r.kind, name: r.name, status: r.health.status, message: r.health.message || "" })),
    };
  }

  const RESOURCE_STATUS = { Degraded: "en erreur", Missing: "absent", Progressing: "en cours", Suspended: "suspendu", Unknown: "inconnu" };

  // Niveau (ok / warn / ko / unknown), libellé court et raisons détaillées
  function envStatus(app) {
    const reasons = [];
    let level = app.health === "Healthy" ? "ok" : "unknown";
    const raise = (next) => {
      const rank = { unknown: 0, ok: 1, warn: 2, ko: 3 };
      if (rank[next] > rank[level]) level = next;
    };
    if (app.health === "Degraded" || app.health === "Missing") {
      raise("ko");
      reasons.push({ level: "ko", text: app.health === "Missing" ? "Ressources manquantes" : "Application dégradée" });
    }
    if (app.operationPhase === "Failed" || app.operationPhase === "Error") {
      raise("ko");
      reasons.push({ level: "ko", text: "Dernier déploiement en échec", detail: app.operationMessage });
    }
    if (app.health === "Progressing" || app.operationPhase === "Running") {
      raise("warn");
      reasons.push({ level: "warn", text: "Déploiement en cours" });
    }
    if (app.sync === "OutOfSync") {
      raise("warn");
      reasons.push({ level: "warn", text: "Désynchronisé de Git" });
    }
    for (const c of app.conditions) {
      if (!/error|warning/i.test(c.type)) continue;
      const lvl = /error/i.test(c.type) ? "ko" : "warn";
      raise(lvl);
      reasons.push({ level: lvl, text: c.type.replace(/([a-z])([A-Z])/g, "$1 $2"), detail: c.message });
    }
    for (const r of app.unhealthy) {
      const lvl = r.status === "Degraded" || r.status === "Missing" ? "ko" : "warn";
      reasons.push({ level: lvl, text: `${r.kind} ${r.name} ${RESOURCE_STATUS[r.status] || r.status}`, detail: r.message, workload: r.name });
    }
    const label = { ok: "En ligne", warn: app.health === "Progressing" || app.operationPhase === "Running" ? "Déploiement…" : "À vérifier", ko: "En erreur", unknown: app.health || "Inconnu" }[level];
    return { level, label, reasons };
  }

  function toEntries(urls, path) {
    const all = [];
    for (const raw of urls) {
      let url;
      try {
        url = new URL(raw);
      } catch {
        continue;
      }
      const isRoot = (url.pathname === "/" || url.pathname === "") && !url.search;
      const key = serviceKey(url, path);
      const service = serviceFor(key, path);
      all.push({
        href: url.href,
        key,
        label: service?.name || capitalize(key),
        hint: service?.hint || "",
        icon: service?.icon || "box",
        group: service?.group || "other",
        order: service?.order ?? 50,
        display: url.host + (isRoot ? "" : url.pathname + url.search),
        subpath: isRoot ? "" : url.pathname + url.search,
      });
    }
    all.sort((a, b) => a.order - b.order || a.label.localeCompare(b.label, "fr") || a.subpath.localeCompare(b.subpath, "fr"));
    return { all, main: all.filter((e) => !e.subpath), others: all.filter((e) => e.subpath) };
  }

  // ---------------------------------------------------------------------------
  // Dates relatives (« il y a 2 heures »), rafraîchies toutes les 30 s
  // ---------------------------------------------------------------------------
  const RTF = new Intl.RelativeTimeFormat("fr", { numeric: "auto" });
  const DATE_FULL = new Intl.DateTimeFormat("fr", { dateStyle: "full", timeStyle: "short" });
  const DATE_SHORT = new Intl.DateTimeFormat("fr", { day: "numeric", month: "short", year: "numeric" });
  const DATE_COMPACT = new Intl.DateTimeFormat("fr", { day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" });

  function relativeTime(ms) {
    const s = Math.round((ms - Date.now()) / 1000);
    const abs = Math.abs(s);
    if (abs < 45) return "à l'instant";
    if (abs < 3600) return RTF.format(Math.round(s / 60), "minute");
    if (abs < 86400) return RTF.format(Math.round(s / 3600), "hour");
    if (abs < 86400 * 30) return RTF.format(Math.round(s / 86400), "day");
    return "le " + DATE_SHORT.format(ms);
  }

  function setTime(node, ms, prefix) {
    node.dataset.acpTs = String(ms);
    node.dataset.acpPrefix = prefix;
    node.setAttribute("datetime", new Date(ms).toISOString());
    node.title = DATE_FULL.format(ms);
    node.textContent = prefix + relativeTime(ms);
    return node;
  }

  function updateTimes() {
    for (const node of document.querySelectorAll("[data-acp-ts]")) {
      const text = node.dataset.acpPrefix + relativeTime(Number(node.dataset.acpTs));
      if (node.textContent !== text) node.textContent = text;
    }
  }
  setInterval(updateTimes, 30_000);

  // ---------------------------------------------------------------------------
  // Construction du DOM injecté
  // ---------------------------------------------------------------------------
  function el(tag, attrs = {}, children = []) {
    const node = document.createElement(tag);
    for (const [k, v] of Object.entries(attrs)) {
      if (k === "class") node.className = v;
      else if (k === "text") node.textContent = v;
      else node.setAttribute(k, v);
    }
    for (const child of children) node.append(child);
    return node;
  }

  // Icônes SVG (tracés type Lucide), décoratives
  const ICONS = {
    copy: ['<rect x="9" y="9" width="13" height="13" rx="2"/>', '<path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1"/>'],
    check: ['<path d="M20 6 9 17l-5-5"/>'],
    external: ['<path d="M15 3h6v6"/>', '<path d="M10 14 21 3"/>', '<path d="M18 13v6a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h6"/>'],
    refresh: ['<path d="M21 12a9 9 0 1 1-3-6.7L21 8"/>', '<path d="M21 3v5h-5"/>'],
    search: ['<circle cx="11" cy="11" r="7"/>', '<path d="m21 21-4.3-4.3"/>'],
    logs: ['<path d="M4 6h16"/>', '<path d="M4 12h10"/>', '<path d="M4 18h13"/>'],
    layers: ['<path d="m12 2 10 5-10 5L2 7z"/>', '<path d="m2 17 10 5 10-5"/>', '<path d="m2 12 10 5 10-5"/>'],
    grid: ['<rect x="3" y="3" width="7" height="7" rx="1.5"/>', '<rect x="14" y="3" width="7" height="7" rx="1.5"/>', '<rect x="3" y="14" width="7" height="7" rx="1.5"/>', '<rect x="14" y="14" width="7" height="7" rx="1.5"/>'],
    settings: ['<path d="M20 7h-9"/>', '<path d="M14 17H5"/>', '<circle cx="17" cy="17" r="3"/>', '<circle cx="7" cy="7" r="3"/>'],
    chart: ['<path d="M3 3v18h18"/>', '<path d="m7 15 4-4 3 3 5-6"/>'],
    monitor: ['<rect x="2" y="3" width="20" height="14" rx="2"/>', '<path d="M8 21h8"/>', '<path d="M12 17v4"/>'],
    users: ['<path d="M16 21v-2a4 4 0 0 0-4-4H6a4 4 0 0 0-4 4v2"/>', '<circle cx="9" cy="7" r="4"/>', '<path d="M22 21v-2a4 4 0 0 0-3-3.87"/>', '<path d="M16 3.13a4 4 0 0 1 0 7.75"/>'],
    shield: ['<path d="M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10z"/>'],
    code: ['<path d="m16 18 6-6-6-6"/>', '<path d="m8 6-6 6 6 6"/>'],
    mail: ['<rect x="2" y="4" width="20" height="16" rx="2"/>', '<path d="m22 7-10 6L2 7"/>'],
    database: ['<ellipse cx="12" cy="5" rx="9" ry="3"/>', '<path d="M3 5v14a9 3 0 0 0 18 0V5"/>', '<path d="M3 12a9 3 0 0 0 18 0"/>'],
    clock: ['<circle cx="12" cy="12" r="10"/>', '<path d="M12 6v6l4 2"/>'],
    box: ['<path d="M21 8a2 2 0 0 0-1-1.73l-7-4a2 2 0 0 0-2 0l-7 4A2 2 0 0 0 3 8v8a2 2 0 0 0 1 1.73l7 4a2 2 0 0 0 2 0l7-4A2 2 0 0 0 21 16z"/>', '<path d="m3.3 7 8.7 5 8.7-5"/>', '<path d="M12 22V12"/>'],
    tag: ['<path d="M12.6 2.6A2 2 0 0 0 11.2 2H4a2 2 0 0 0-2 2v7.2a2 2 0 0 0 .6 1.4l8.7 8.7a2.4 2.4 0 0 0 3.4 0l6.6-6.6a2.4 2.4 0 0 0 0-3.4z"/>', '<circle cx="7.5" cy="7.5" r="1.5"/>'],
    commit: ['<circle cx="12" cy="12" r="3"/>', '<path d="M3 12h6"/>', '<path d="M15 12h6"/>'],
    branch: ['<path d="M6 3v12"/>', '<circle cx="18" cy="6" r="3"/>', '<circle cx="6" cy="18" r="3"/>', '<path d="M18 9a9 9 0 0 1-9 9"/>'],
    user: ['<circle cx="12" cy="8" r="4"/>', '<path d="M6 21v-2a6 6 0 0 1 12 0v2"/>'],
    calendar: ['<rect x="3" y="4" width="18" height="18" rx="2"/>', '<path d="M16 2v4"/>', '<path d="M8 2v4"/>', '<path d="M3 10h18"/>'],
    alert: ['<path d="m21.73 18-8-14a2 2 0 0 0-3.48 0l-8 14A2 2 0 0 0 4 21h16a2 2 0 0 0 1.73-3z"/>', '<path d="M12 9v4"/>', '<path d="M12 17h.01"/>'],
    rocket: ['<path d="M4.5 16.5c-1.5 1.26-2 5-2 5s3.74-.5 5-2c.71-.84.7-2.13-.09-2.91a2.18 2.18 0 0 0-2.91-.09z"/>', '<path d="m12 15-3-3a22 22 0 0 1 2-3.95A12.88 12.88 0 0 1 22 2c0 2.72-.78 7.5-6 11a22.35 22.35 0 0 1-4 2z"/>', '<path d="M9 12H4s.55-3.03 2-4c1.62-1.08 5 0 5 0"/>', '<path d="M12 15v5s3.03-.55 4-2c1.08-1.62 0-5 0-5"/>'],
    chevron: ['<path d="m9 18 6-6-6-6"/>'],
    folder: ['<path d="M4 20h16a2 2 0 0 0 2-2V8a2 2 0 0 0-2-2h-7.9a2 2 0 0 1-1.7-.9l-.8-1.2A2 2 0 0 0 7.9 3H4a2 2 0 0 0-2 2v13a2 2 0 0 0 2 2z"/>'],
  };

  function icon(name) {
    const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
    for (const [k, v] of Object.entries({
      viewBox: "0 0 24 24", width: "14", height: "14", fill: "none", stroke: "currentColor",
      "stroke-width": "2", "stroke-linecap": "round", "stroke-linejoin": "round",
      "aria-hidden": "true", focusable: "false", class: `acp-icon acp-icon--${name}`,
    })) svg.setAttribute(k, v);
    svg.innerHTML = ICONS[name].join("");
    return svg;
  }

  // Teinte stable par libellé, pour que « Admin » ait toujours la même couleur
  function hueFor(entry) {
    if (entry.key === "") return 165;
    const label = entry.label;
    let h = 0;
    for (const c of label) h = (h * 31 + c.charCodeAt(0)) % 360;
    return h;
  }

  // Environnement déduit du path : shop-preprod → preprod
  const ENV_RE = /-(dev|develop|recette|staging|preprod|prod|production)$/i;
  function envOf(path) {
    const m = path.match(ENV_RE);
    if (!m) return null;
    const env = m[1].toLowerCase();
    return { base: path.slice(0, -m[0].length), env: env === "production" ? "prod" : env === "develop" ? "dev" : env };
  }

  let liveRegion = null;
  function announce(message) {
    if (!liveRegion || !liveRegion.isConnected) {
      liveRegion = el("div", { class: "acp-sr-only", "aria-live": "polite", role: "status" });
      document.body.append(liveRegion);
    }
    liveRegion.textContent = "";
    // Laisser le temps au lecteur d'écran de voir le changement
    setTimeout(() => (liveRegion.textContent = message), 50);
  }

  async function copyText(text) {
    try {
      await navigator.clipboard.writeText(text);
      return true;
    } catch {
      const ta = el("textarea", { class: "acp-sr-only", "aria-hidden": "true" });
      ta.value = text;
      document.body.append(ta);
      ta.select();
      const ok = document.execCommand("copy");
      ta.remove();
      return ok;
    }
  }

  function buildCopyButton(entry) {
    const idleLabel = `Copier l'URL ${entry.label} : ${entry.href}`;
    const btn = el("button", {
      type: "button",
      class: "acp-copy",
      "aria-label": idleLabel,
      title: "Copier l'URL",
    }, [icon("copy")]);
    btn.addEventListener("click", async (e) => {
      e.preventDefault();
      const ok = await copyText(entry.href);
      if (!ok) return;
      clearTimeout(btn._acpTimer);
      btn.replaceChildren(icon("check"));
      btn.classList.add("acp-copy--done");
      btn.setAttribute("aria-label", `URL ${entry.label} copiée`);
      announce(`URL ${entry.label} copiée`);
      btn._acpTimer = setTimeout(() => {
        btn.replaceChildren(icon("copy"));
        btn.classList.remove("acp-copy--done");
        btn.setAttribute("aria-label", idleLabel);
      }, COPY_FEEDBACK_MS);
    });
    return btn;
  }

  function buildRow(entry) {
    const link = el(
      "a",
      {
        class: "acp-url__link",
        href: entry.href,
        target: "_blank",
        rel: "noopener noreferrer",
        title: entry.hint ? `${entry.hint}\n${entry.href}` : entry.href,
        "aria-label": `${entry.label} : ${entry.display} (nouvel onglet)`,
      },
      [
        el("span", { class: "acp-url__label", text: entry.label }),
        el("span", { class: "acp-url__host", text: entry.display }),
        icon("external"),
      ]
    );
    const row = el("li", { class: "acp-url" }, [link, buildCopyButton(entry)]);
    row.style.setProperty("--acp-hue", hueFor(entry));
    return row;
  }

  // Empêche le clic sur nos éléments d'ouvrir l'application (handler React de la tuile).
  const STOPPED_EVENTS = ["click", "auxclick", "dblclick", "mousedown", "mouseup", "pointerdown", "pointerup", "keydown", "keyup"];

  function buildBlock({ name, app, variant, sig }) {
    const block = el("div", {
      class: `acp-urls acp-urls--${variant}`,
      role: "group",
      "aria-label": `URLs exposées de ${app.path || name}`,
      "data-acp-app": name,
      "data-sig": sig,
    });
    for (const type of STOPPED_EVENTS) block.addEventListener(type, (e) => e.stopPropagation());

    const { main, others } = toEntries(app.urls, app.path);
    if (!main.length && !others.length) {
      block.append(el("p", { class: "acp-empty", text: "Aucune URL exposée" }));
      return block;
    }
    if (main.length) block.append(el("ul", { class: "acp-urls__list" }, main.map(buildRow)));
    if (others.length) {
      const n = others.length;
      block.append(
        el("details", { class: "acp-more" }, [
          el("summary", { class: "acp-more__summary", text: `+ ${n} autre${n > 1 ? "s" : ""} chemin${n > 1 ? "s" : ""}` }),
          el("ul", { class: "acp-urls__list" }, others.map(buildRow)),
        ])
      );
    }
    return block;
  }

  // Insère ou remplace le bloc à côté de `anchor` ; ne fait rien si la signature est identique.
  function upsertBlock(anchor, position, name, app, variant) {
    const sig = name + "|" + app.urls.join(" ");
    const existing = position === "after" ? anchor.nextElementSibling : anchor.previousElementSibling;
    if (existing?.classList.contains("acp-urls")) {
      if (existing.dataset.sig === sig) return;
      existing.replaceWith(buildBlock({ name, app, variant, sig }));
      return;
    }
    anchor.insertAdjacentElement(position === "after" ? "afterend" : "beforebegin", buildBlock({ name, app, variant, sig }));
  }

  // ---------------------------------------------------------------------------
  // Rendu
  // ---------------------------------------------------------------------------
  function nameFromClasses(node) {
    for (const cls of node.classList) {
      if (QE_RE.test(cls)) return cls.replace(QE_RE, "");
    }
    for (const cls of node.classList) {
      const m = cls.match(LIST_CLASS_RE);
      if (m) return m[1];
    }
    return null;
  }

  function findAppName(root) {
    const own = nameFromClasses(root);
    if (own) return own;
    for (const node of root.querySelectorAll('[class*="applications-list-"]')) {
      if (node.closest(".acp-urls")) continue;
      const name = nameFromClasses(node);
      if (name) return name;
    }
    return null;
  }

  function hideFields(tile) {
    for (const row of tile.querySelectorAll(".applications-tiles__fields > .applications-tiles__field-row")) {
      const label = row.querySelector(".applications-tiles__field-label")?.textContent || "";
      const key = label.trim().replace(/:$/, "").toLowerCase();
      row.classList.toggle("acp-hidden", HIDDEN_SET.has(key));
    }
  }

  function decorateTitle(tile, path) {
    if (!path) return;
    const title =
      tile.querySelector(".applications-tiles__title-col .applications-list__title") ||
      tile.querySelector(".applications-list__title");
    if (!title) return;
    title.classList.add("acp-id");
    const prev = title.previousElementSibling;
    if (prev?.classList.contains("acp-title")) {
      if (prev.dataset.path === path) return;
      prev.remove();
    }
    const env = envOf(path);
    const heading = el("div", { class: "acp-title", "data-path": path, title: path }, [
      el("span", { class: "acp-title__name", text: env ? env.base : path }),
    ]);
    if (env) heading.append(el("span", { class: `acp-envtag acp-envtag--${env.env}`, text: env.env }));
    title.insertAdjacentElement("beforebegin", heading);
  }

  function renderTiles() {
    for (const tile of document.querySelectorAll(".applications-tiles__item")) {
      const name = findAppName(tile);
      if (!name) continue;
      tile.classList.add("acp-tile");
      hideFields(tile);
      const app = state.apps?.get(name);
      if (!app) continue;
      decorateTitle(tile, app.path);
      const fields = tile.querySelector(".applications-tiles__fields");
      if (fields) upsertBlock(fields, "before", name, app, "tile");
    }
  }

  // Bonus vue liste : best effort, on ajoute une ligne d'URLs après le contenu de la ligne.
  function renderListRows() {
    for (const row of document.querySelectorAll(".applications-list__entry")) {
      if (row.closest(".applications-tiles__item") || row.querySelector(".applications-tiles__item")) continue;
      const name = findAppName(row);
      const app = name && state.apps?.get(name);
      if (!app) continue;
      const anchor = [...row.children].filter((c) => !c.classList.contains("acp-urls")).at(-1);
      if (anchor) upsertBlock(anchor, "after", name, app, "row");
    }
  }

  function currentDetailAppName() {
    const segs = location.pathname.split("/").filter(Boolean);
    return segs[0] === "applications" && segs.length >= 2 ? decodeURIComponent(segs.at(-1)) : null;
  }

  function renderDetail() {
    const name = currentDetailAppName();
    const panel = name ? document.querySelector(".application-details__status-panel") : null;
    // Nettoyage des barres orphelines (navigation SPA vers une autre page / une autre app)
    for (const bar of document.querySelectorAll(".acp-urls--chips")) {
      if (!panel || bar.previousElementSibling !== panel || bar.dataset.acpApp !== name) bar.remove();
    }
    const app = panel && state.apps?.get(name);
    if (app) upsertBlock(panel, "after", name, app, "chips");
  }

  // ---------------------------------------------------------------------------
  // Console Pro Max : vue claire et simple, posée au-dessus de la liste ArgoCD
  // (éléments frères du root React, ajoutés dans <body>)
  // ---------------------------------------------------------------------------
  const VIEW_KEY = "acp:view";
  const SORT_KEY = "acp:sort";
  const PROJECT_KEY = "acp:project";
  const ENV_ORDER = ["dev", "recette", "staging", "preprod", "prod"];
  const ENV_TYPES = {
    dev: "Développement",
    recette: "Recette",
    staging: "Staging",
    preprod: "Pré-production",
    prod: "Production",
  };
  // Familles utilisées par le filtre de type
  const ENV_FAMILY = { dev: "dev", recette: "dev", staging: "preprod", preprod: "preprod", prod: "prod" };
  const TYPE_FILTERS = [
    ["", "Tous"],
    ["dev", "Dev"],
    ["preprod", "Préprod"],
    ["prod", "Prod"],
  ];

  function readPref(key, fallback) {
    try {
      return localStorage.getItem(key) ?? fallback;
    } catch {
      return fallback;
    }
  }

  function writePref(key, value) {
    try {
      localStorage.setItem(key, value);
    } catch {}
  }

  let view = readPref(VIEW_KEY, "ui");
  let sortMode = readPref(SORT_KEY, "project");
  let projectFilter = readPref(PROJECT_KEY, "");
  let typeFilter = "";
  let statusFilter = ""; // "issues" = seulement les environnements à surveiller
  const rowToggles = new Map();
  const expanded = new Set();

  function setView(next) {
    view = next;
    writePref(VIEW_KEY, next);
    scheduleRender();
  }

  function setSort(next) {
    sortMode = next;
    writePref(SORT_KEY, next);
    scheduleRender();
  }

  function setProject(next) {
    projectFilter = next;
    writePref(PROJECT_KEY, next);
    ui?.content.scrollTo({ top: 0 });
    scheduleRender();
  }

  function setType(next) {
    typeFilter = next;
    scheduleRender();
    applyFilter();
  }

  function hashHue(text) {
    let h = 0;
    for (const c of text) h = (h * 31 + c.charCodeAt(0)) % 360;
    return h;
  }

  function avatar(text, extraClass = "") {
    const node = el("span", { class: `acp-avatar ${extraClass}`, "aria-hidden": "true", text: (text || "?").charAt(0).toUpperCase() });
    node.style.setProperty("--acp-hue", hashHue(text || ""));
    return node;
  }

  // Pastille d'icône colorée d'un service (teinte stable par nom)
  function serviceIcon(service, extraClass) {
    const node = el("span", { class: `acp-avatar acp-avatar--icon ${extraClass}`, "aria-hidden": "true" }, [icon(service.icon || "box")]);
    node.style.setProperty("--acp-hue", service.key === "" ? 262 : hashHue(service.name));
    return node;
  }

  function projectOf(app) {
    return envOf(app.path)?.base || app.path || app.name;
  }

  function grafanaLogsUrl(workload) {
    const params = new URLSearchParams();
    params.append("patterns", "[]");
    params.append("from", GRAFANA.from);
    params.append("to", "now");
    params.append("var-ds", GRAFANA.datasource);
    params.append("var-filters", `service_name|=|${workload.name}`);
    if (GRAFANA.namespaceLabel && workload.namespace) {
      params.append("var-filters", `${GRAFANA.namespaceLabel}|=|${workload.namespace}`);
    }
    for (const key of ["var-fields", "var-levels", "var-metadata", "var-patterns", "var-lineFilterV2", "var-lineFilters", "var-lineFormat", "var-jsonFields", "var-all-fields"]) {
      params.append(key, "");
    }
    params.append("timezone", "browser");
    params.append("urlColumns", "[]");
    params.append("visualizationType", '"logs"');
    params.append("displayedFields", "[]");
    params.append("userDisplayedFields", "false");
    params.append("sortOrder", '"Descending"');
    params.append("wrapLogMessage", String(GRAFANA.wrap));
    params.append("prettifyLogMessage", String(GRAFANA.prettify));
    return `${GRAFANA.base}/service/${encodeURIComponent(workload.name)}/logs?${params}`;
  }

  // Services d'un environnement : URLs exposées + workloads (logs) regroupés par service
  function servicesOf(app) {
    const workloadMeta = PROJECT_WORKLOADS[projectOf(app)] || {};
    const services = new Map();
    const ensure = (key, defaults) => {
      if (!services.has(key)) services.set(key, { key, urls: [], subpaths: [], logs: [], ...defaults });
      return services.get(key);
    };
    for (const entry of toEntries(app.urls, app.path).all) {
      const service = ensure(entry.key, { name: entry.label, hint: entry.hint, icon: entry.icon, group: entry.group, order: entry.order });
      (entry.subpath ? service.subpaths : service.urls).push(entry);
    }
    const seen = new Set();
    for (const workload of app.workloads) {
      if (seen.has(workload.name)) continue;
      seen.add(workload.name);
      const meta = workloadMeta[workload.name];
      const key = meta?.service ?? (services.has(workload.name) ? workload.name : `workload:${workload.name}`);
      const service = ensure(key, { name: meta?.name || workload.name, hint: meta?.hint || "", icon: meta?.icon || "box", group: "other", order: meta?.order ?? 60 });
      service.logs.push({ ...workload, label: meta?.name || workload.name, order: meta?.order ?? 60 });
    }
    for (const service of services.values()) {
      service.logs.sort((a, b) => a.order - b.order);
      const names = new Set(service.logs.map((w) => w.name));
      service.issues = app.unhealthy.filter((r) => names.has(r.name));
    }
    return [...services.values()].sort((a, b) => a.order - b.order || a.name.localeCompare(b.name, "fr"));
  }

  function isListRoute() {
    const segs = location.pathname.split("/").filter(Boolean);
    return segs.length === 1 && segs[0] === "applications";
  }

  // --- Squelette de la console ------------------------------------------------
  let ui = null;

  // Sécurité : scripts bloqués par la CSP imposée par l'extension (rules/csp.json)
  const blockedScripts = [];
  document.addEventListener("securitypolicyviolation", (e) => {
    const directive = e.effectiveDirective || e.violatedDirective || "";
    if (!/^(script-src|worker-src|object-src)/.test(directive)) return;
    blockedScripts.push({ source: e.blockedURI || "inline", directive });
    console.warn("[Argo CD Pro Max] Script bloqué par la CSP :", e.blockedURI || "inline", `(${directive})`);
    scheduleRender();
  });

  function segmented(label, items, onPick) {
    const buttons = items.map(([value, text]) => {
      const btn = el("button", { type: "button", class: "acp-seg__btn", "data-value": value, text });
      btn.addEventListener("click", () => onPick(value));
      return btn;
    });
    return { node: el("div", { class: "acp-seg", role: "group", "aria-label": label }, buttons), buttons };
  }

  function buildConsole() {
    const railLink = (iconName, label, attrs) =>
      el("a", { class: "acp-rail__item", "aria-label": label, "data-tip": label, ...attrs }, [icon(iconName)]);
    const toArgo = el("button", { type: "button", class: "acp-rail__item", "aria-label": "Interface ArgoCD", "data-tip": "Interface ArgoCD" }, [icon("grid")]);
    toArgo.addEventListener("click", () => setView("argo"));

    const rail = el("nav", { class: "acp-rail", "aria-label": "Navigation principale" }, [
      el("span", { class: "acp-logo", title: "Argo CD Pro Max", "aria-hidden": "true", text: "A+" }),
      el("ul", { class: "acp-rail__list" }, [
        el("li", {}, [railLink("layers", "Environnements", { href: "/applications", "aria-current": "page" })]),
        el("li", {}, [toArgo]),
        GRAFANA.base ? el("li", {}, [railLink("chart", "Grafana", { href: new URL(GRAFANA.base).origin + "/", target: "_blank", rel: "noopener noreferrer" })]) : "",
      ]),
      el("ul", { class: "acp-rail__list acp-rail__list--bottom" }, [
        el("li", {}, [railLink("settings", "Paramètres ArgoCD", { href: "/settings" })]),
      ]),
    ]);

    const projects = el("ul", { class: "acp-panel__list" });
    const panel = el("aside", { class: "acp-panel", "aria-labelledby": "acp-panel-title" }, [
      el("div", { class: "acp-panel__head" }, [
        el("p", { class: "acp-panel__org" }, [el("strong", { text: "Argo CD Pro Max" }), PLATFORM ? ` · ${PLATFORM}` : ""]),
        el("h2", { class: "acp-panel__title", id: "acp-panel-title", text: "Projets" }),
      ]),
      el("div", { class: "acp-panel__scroll" }, [projects]),
      el("p", { class: "acp-panel__foot" }, [el("kbd", { text: "/" }), " rechercher  ", el("kbd", { text: "Échap" }), " effacer"]),
      el("p", { class: "acp-panel__egg", text: "C'est comme Argo CD, mais en joli ;)" }),
    ]);

    const crumb = el("span", { class: "acp-crumb__current" });
    const updated = el("time", { class: "acp-top__updated" });
    const security = el("span", { class: "acp-sec", hidden: "" }, [icon("shield"), el("span", { class: "acp-sec__text" })]);
    const refresh = el("button", { type: "button", class: "acp-btn acp-btn--ghost acp-btn--icon", "aria-label": "Actualiser", "data-tip": "Actualiser" }, [icon("refresh")]);
    refresh.addEventListener("click", () => {
      state.fetchedAt = 0;
      scheduleRender();
    });
    const top = el("header", { class: "acp-top" }, [
      el("nav", { class: "acp-crumb", "aria-label": "Fil d'Ariane" }, [
        el("span", { text: PLATFORM || "Argo CD" }),
        el("span", { class: "acp-crumb__sep", "aria-hidden": "true", text: "/" }),
        crumb,
      ]),
      el("div", { class: "acp-top__right" }, [security, updated, refresh]),
    ]);

    const search = el("input", {
      id: "acp-search",
      class: "acp-search__input",
      type: "search",
      placeholder: "Rechercher un environnement, un service, une URL…",
      autocomplete: "off",
      spellcheck: "false",
    });
    search.addEventListener("input", applyFilter);
    search.addEventListener("keydown", (e) => {
      if (e.key === "Escape") {
        search.value = "";
        applyFilter();
      }
    });
    const types = segmented("Filtrer par type d'environnement", TYPE_FILTERS, setType);
    const sorts = segmented("Trier", [["project", "Par projet"], ["recent", "Récents"]], setSort);

    const title = el("h1", { class: "acp-page__title", text: "Environnements" });
    const subtitle = el("p", { class: "acp-page__subtitle" });
    const list = el("div", { class: "acp-list" });
    const overview = el("div", { class: "acp-overview" });
    const noResult = el("div", { class: "acp-empty-state", hidden: "" }, [
      el("p", { class: "acp-empty-state__title", text: "Aucun environnement" }),
      el("p", { class: "acp-empty-state__text" }),
    ]);

    const content = el("div", { class: "acp-content" }, [
      top,
      el("div", { class: "acp-page" }, [
        el("div", { class: "acp-page__head" }, [title, subtitle]),
        overview,
        el("div", { class: "acp-toolbar" }, [
          el("div", { class: "acp-search" }, [
            icon("search"),
            el("label", { class: "acp-sr-only", for: "acp-search", text: "Rechercher un environnement, un service ou une URL" }),
            search,
          ]),
          types.node,
          sorts.node,
        ]),
        list,
        noResult,
      ]),
    ]);

    const root = el("div", { class: "acp-app", role: "region", "aria-label": "Argo CD Pro Max : environnements" }, [rail, panel, content]);
    // Isole la vue des raccourcis clavier d'ArgoCD (en gardant « / » pour la recherche)
    root.addEventListener("keydown", (e) => {
      onSlash(e);
      e.stopPropagation();
    });

    const fab = el("button", { type: "button", class: "acp-fab", hidden: "" }, [icon("layers"), el("span", { text: "Vue Pro Max" })]);
    fab.addEventListener("click", () => setView("ui"));

    document.body.append(root, fab);
    return { root, content, security, overview, kpiIssues: null, list, search, crumb, subtitle, updated, refresh, noResult, fab, projects, typeButtons: types.buttons, sortButtons: sorts.buttons };
  }

  // --- Panneau projets ----------------------------------------------------------
  function renderProjects() {
    const counts = new Map();
    for (const app of state.apps?.values() || []) {
      const project = projectOf(app);
      counts.set(project, (counts.get(project) || 0) + 1);
    }
    if (state.apps && projectFilter && !counts.has(projectFilter)) projectFilter = "";
    const item = (key, label, n, lead) => {
      const btn = el("button", { type: "button", class: "acp-panel__item", "aria-pressed": String(projectFilter === key) }, [
        lead,
        el("span", { class: "acp-panel__name", text: label }),
        el("span", { class: "acp-panel__count", text: String(n) }),
      ]);
      btn.addEventListener("click", () => setProject(key));
      return el("li", {}, [btn]);
    };
    const total = [...counts.values()].reduce((a, b) => a + b, 0);
    const keys = [...counts.keys()].sort((a, b) => a.localeCompare(b, "fr"));
    ui.projects.replaceChildren(
      item("", "Tous les projets", total, el("span", { class: "acp-avatar acp-avatar--all", "aria-hidden": "true" }, [icon("layers")])),
      ...keys.map((k) => item(k, k, counts.get(k), avatar(k)))
    );
  }

  // --- Lignes d'environnement ---------------------------------------------------
  function externalLink(attrs, children) {
    return el("a", { target: "_blank", rel: "noopener noreferrer", ...attrs }, children);
  }

  function buildQuickLinks(services, toggle) {
    const quick = services.filter((s) => s.urls.length && (s.group === "apps" || s.group === "api"));
    const rest = services.filter((s) => s.urls.length).length - quick.length;
    const items = quick.map((s) =>
      el("li", {}, [
        externalLink({ class: "acp-quick", href: s.urls[0].href, title: s.hint ? `${s.hint}\n${s.urls[0].href}` : s.urls[0].href, "aria-label": `${s.name} (nouvel onglet)` }, [
          serviceIcon(s, "acp-avatar--xs"),
          el("span", { text: s.name }),
          icon("external"),
        ]),
      ])
    );
    if (rest > 0) {
      const more = el("button", { type: "button", class: "acp-quick acp-quick--more", "aria-label": `${rest} autre${rest > 1 ? "s" : ""} service${rest > 1 ? "s" : ""} : afficher le détail`, text: `+${rest}` });
      more.addEventListener("click", () => toggle(true));
      items.push(el("li", {}, [more]));
    }
    if (!items.length) return el("span", { class: "acp-muted", text: "Aucune URL exposée" });
    return el("ul", { class: "acp-quicks" }, items);
  }

  function buildServiceRow(service) {
    const urlCell = el("div", { class: "acp-svc__url" });
    if (service.urls.length) {
      for (const entry of service.urls) {
        urlCell.append(
          el("div", { class: "acp-svc__urlrow" }, [
            externalLink({ class: "acp-svc__link", href: entry.href, title: entry.href, "aria-label": `Ouvrir ${service.name} : ${entry.display} (nouvel onglet)` }, [
              el("span", { class: "acp-svc__host", text: entry.display }),
              icon("external"),
            ]),
            buildCopyButton(entry),
          ])
        );
      }
    }
    if (service.subpaths.length) {
      urlCell.append(
        el(
          "ul",
          { class: "acp-svc__paths", "aria-label": `Autres chemins de ${service.name}` },
          service.subpaths.map((entry) =>
            el("li", {}, [
              externalLink({ class: "acp-path", href: entry.href, title: entry.href, "aria-label": `${service.name} ${entry.subpath} (nouvel onglet)` }, [
                el("span", { text: entry.subpath }),
                icon("external"),
              ]),
            ])
          )
        )
      );
    }
    if (!service.urls.length && !service.subpaths.length) urlCell.append(el("span", { class: "acp-muted", text: "Pas d'URL publique" }));

    const logs = el(
      "div",
      { class: "acp-svc__logs" },
      (GRAFANA.base ? service.logs : []).map((workload) =>
        externalLink(
          {
            class: "acp-btn acp-btn--sm",
            href: grafanaLogsUrl(workload),
            title: `Logs de ${workload.name} dans Grafana`,
            "aria-label": `Logs ${workload.label} dans Grafana (nouvel onglet)`,
          },
          [icon("logs"), el("span", { text: service.logs.length > 1 ? workload.label : "Logs" })]
        )
      )
    );

    const issue = service.issues[0];
    const issueLevel = issue && (issue.status === "Degraded" || issue.status === "Missing") ? "ko" : "warn";
    return el("li", { class: "acp-svc" + (issue ? ` acp-svc--${issueLevel}` : "") }, [
      el("div", { class: "acp-svc__id" }, [
        serviceIcon(service, "acp-avatar--svc"),
        el("div", { class: "acp-svc__names" }, [
          el("span", { class: "acp-svc__name" }, [
            service.name,
            issue ? statusPill({ level: issueLevel, label: RESOURCE_STATUS[issue.status] ? capitalize(RESOURCE_STATUS[issue.status]) : issue.status }) : "",
          ]),
          issue && issue.message
            ? el("span", { class: `acp-svc__issue acp-svc__issue--${issueLevel}`, title: issue.message, text: issue.message })
            : service.hint
              ? el("span", { class: "acp-svc__hint", text: service.hint })
              : "",
        ]),
      ]),
      urlCell,
      logs,
    ]);
  }

  function argoHrefOf(app) {
    return app.namespace
      ? `/applications/${encodeURIComponent(app.namespace)}/${encodeURIComponent(app.name)}`
      : `/applications/${encodeURIComponent(app.name)}`;
  }

  function statusPill({ level, label }) {
    return el("span", { class: `acp-status acp-status--${level}` }, [el("span", { class: "acp-status__dot", "aria-hidden": "true" }), label]);
  }

  // --- Vue d'ensemble : indicateurs et environnements à surveiller ---------------
  function setStatusFilter(next) {
    statusFilter = next;
    ui.kpiIssues?.setAttribute("aria-pressed", String(next === "issues"));
    applyFilter();
  }

  function kpi(iconName, label, value, tone, onClick) {
    const body = [
      el("span", { class: "acp-kpi__icon", "aria-hidden": "true" }, [icon(iconName)]),
      el("span", { class: "acp-kpi__body" }, [el("span", { class: "acp-kpi__value", text: String(value) }), el("span", { class: "acp-kpi__label", text: label })]),
    ];
    if (!onClick) return el("div", { class: `acp-kpi acp-kpi--${tone}` }, body);
    const btn = el("button", { type: "button", class: `acp-kpi acp-kpi--${tone} acp-kpi--action`, "aria-pressed": String(statusFilter === "issues"), title: "Afficher seulement ces environnements" }, body);
    btn.addEventListener("click", onClick);
    return btn;
  }

  // « 3/3 en ligne » pour une zone, rouge dès qu'un environnement est en erreur
  function zoneKpi(iconName, label, rows) {
    const ok = rows.filter((r) => r.status.level === "ok").length;
    const tone = rows.some((r) => r.status.level === "ko") ? "ko" : rows.some((r) => r.status.level === "warn") ? "warn" : rows.length ? "ok" : "neutral";
    return kpi(iconName, `${label} · en ligne`, `${ok}/${rows.length}`, tone);
  }

  function revealRow(name) {
    ui.search.value = "";
    typeFilter = "";
    scheduleRender();
    applyFilter();
    const row = ui.list.querySelector(`[data-app="${CSS.escape(name)}"]`);
    if (!row) return;
    rowToggles.get(name)?.(true);
    row.scrollIntoView({ behavior: "smooth", block: "start" });
    row.querySelector(".acp-env__toggle")?.focus({ preventScroll: true });
  }

  function buildWatchCard({ app, status }) {
    const env = envOf(app.path)?.env;
    const reasons = el(
      "ul",
      { class: "acp-watch__reasons" },
      status.reasons.slice(0, 4).map((r) =>
        el("li", { class: `acp-watch__reason acp-watch__reason--${r.level}` }, [
          el("span", { class: "acp-watch__reason-text", text: r.text }),
          r.detail ? el("span", { class: "acp-watch__reason-detail", title: r.detail, text: r.detail }) : "",
        ])
      )
    );
    const detailBtn = el("button", { type: "button", class: "acp-btn acp-btn--sm", text: "Voir le détail" });
    detailBtn.addEventListener("click", () => revealRow(app.name));
    const actions = el("div", { class: "acp-watch__actions" }, [detailBtn]);
    const workloadName = status.reasons.find((r) => r.workload)?.workload;
    const workload = app.workloads.find((w) => w.name === workloadName);
    if (workload && GRAFANA.base) {
      actions.append(
        externalLink({ class: "acp-btn acp-btn--sm", href: grafanaLogsUrl(workload), "aria-label": `Logs de ${workload.name} dans Grafana (nouvel onglet)` }, [
          icon("logs"),
          el("span", { text: `Logs ${workload.name}` }),
        ])
      );
    }
    actions.append(el("a", { class: "acp-btn acp-btn--sm acp-btn--ghost", href: argoHrefOf(app) }, [icon("grid"), el("span", { text: "ArgoCD" })]));
    return el("li", { class: `acp-watch__card acp-watch__card--${status.level}` }, [
      el("div", { class: "acp-watch__head" }, [
        statusPill(status),
        el("span", { class: "acp-watch__name", text: app.path || app.name }),
        env ? el("span", { class: `acp-type acp-type--${ENV_FAMILY[env] || env}`, text: ENV_TYPES[env] || env }) : "",
      ]),
      reasons,
      actions,
    ]);
  }

  function renderOverview() {
    if (!state.apps) {
      ui.overview.replaceChildren();
      ui.kpiIssues = null;
      return;
    }
    const apps = [...state.apps.values()].filter((a) => !projectFilter || projectOf(a) === projectFilter);
    const rows = apps.map((app) => ({ app, status: envStatus(app) }));
    const severity = (r) => (r.status.level === "ko" ? 0 : 1);
    const isProd = (r) => (envOf(r.app.path)?.env === "prod" ? 0 : 1);
    const issues = rows
      .filter((r) => r.status.level === "ko" || r.status.level === "warn")
      .sort((a, b) => isProd(a) - isProd(b) || severity(a) - severity(b) || (a.app.path || a.app.name).localeCompare(b.app.path || b.app.name, "fr"));
    const errors = issues.filter((r) => r.status.level === "ko").length;
    const issuesTile = kpi(
      "alert",
      errors ? `à surveiller, dont ${errors} en erreur` : "à surveiller",
      issues.length,
      errors ? "ko" : issues.length ? "warn" : "ok",
      () => setStatusFilter(statusFilter === "issues" ? "" : "issues")
    );
    ui.kpiIssues = issuesTile;
    const tiles = el("div", { class: "acp-kpis" }, [
      zoneKpi("shield", "Production", rows.filter((r) => envOf(r.app.path)?.env === "prod")),
      zoneKpi("layers", "Développement", rows.filter((r) => envOf(r.app.path)?.env !== "prod")),
      issuesTile,
      kpi("rocket", "déployés sur 24 h", apps.filter((a) => a.deployedAt > Date.now() - 86_400_000).length, "brand"),
    ]);
    const watch = issues.length
      ? el("section", { class: "acp-watch", "aria-labelledby": "acp-watch-title" }, [
          el("h2", { class: "acp-watch__title", id: "acp-watch-title" }, [icon("alert"), "À surveiller"]),
          el("ul", { class: "acp-watch__list" }, issues.map(buildWatchCard)),
        ])
      : el("p", { class: "acp-allgood" }, [icon("check"), "Tout est opérationnel : aucun environnement en erreur, en cours de déploiement ou désynchronisé."]);
    ui.overview.replaceChildren(tiles, watch);
  }

  // Puce tag / commit, cliquable vers le dépôt (GitHub / GitLab) quand il est connu
  function refChip(iconName, text, href, title) {
    const children = [icon(iconName), el("span", { text })];
    return href
      ? externalLink({ class: "acp-ref acp-ref--link", href, title: `${title} (ouvrir dans le dépôt)` }, children)
      : el("span", { class: "acp-ref", title }, children);
  }

  function buildRefs(app) {
    const chips = [];
    if (app.version) chips.push(refChip("tag", app.version, tagUrl(app), `Tag d'image déployé : ${app.versionFull}`));
    // Un SHA seul n'apporte rien : la puce commit n'apparaît que si elle mène au dépôt
    const commit = commitUrl(app, app.revision);
    if (commit) chips.push(refChip("commit", app.revision.slice(0, 7), commit, `Commit déployé : ${app.revision}`));
    return chips.length ? el("div", { class: "acp-refs" }, chips) : null;
  }

  // Panneau « Déploiement » dans le détail d'un environnement
  function buildDeployPanel(app) {
    const facts = el("dl", { class: "acp-facts" });
    const fact = (iconName, label, value) => {
      if (!value) return;
      facts.append(el("div", { class: "acp-fact" }, [el("dt", {}, [icon(iconName), label]), el("dd", {}, [value])]));
    };
    fact("calendar", "Dernier déploiement", app.deployedAt ? `${DATE_FULL.format(app.deployedAt)} (${relativeTime(app.deployedAt)})` : "");
    fact("user", "Déclenché par", app.initiatedBy);
    fact("tag", "Version (tag d'image)", app.versionFull ? refChip("tag", app.versionFull, tagUrl(app), "Tag d'image déployé") : "");
    const code = codeRepo(app);
    fact("code", "Dépôt de code", code ? externalLink({ class: "acp-fact__link", href: code }, [repoLabel(code)]) : "");
    const manifests = repoWebUrl(app.repoURL);
    const commit = commitUrl(app, app.revision);
    fact("commit", "Commit gitops", commit ? refChip("commit", app.revision.slice(0, 7), commit, `Commit : ${app.revision}`) : "");
    fact(
      "branch",
      "Dépôt gitops (ArgoCD)",
      app.repoURL
        ? el("span", {}, [
            manifests ? externalLink({ class: "acp-fact__link", href: manifests }, [repoLabel(manifests)]) : app.repoURL,
            app.targetRevision ? el("span", { class: "acp-fact__muted", text: ` · ${app.targetRevision}` }) : "",
          ])
        : ""
    );
    for (const [key, value] of app.gitMeta) fact("branch", key.replace(/^.*\//, ""), el("span", { class: "acp-mono", title: key, text: value }));

    const history = app.history.filter((h) => h.at);
    const historyBlock = history.length
      ? el("div", { class: "acp-history" }, [
          el("p", { class: "acp-history__title", text: "Historique des déploiements" }),
          el(
            "ol",
            { class: "acp-history__list" },
            history.map((h, i) =>
              el("li", { class: "acp-history__item" + (i === 0 ? " acp-history__item--current" : "") }, [
                el("span", { class: "acp-history__dot", "aria-hidden": "true" }),
                el("time", { class: "acp-history__date", datetime: new Date(h.at).toISOString(), title: DATE_FULL.format(h.at), text: DATE_COMPACT.format(h.at) }),
                commitUrl(app, h.revision) ? refChip("commit", h.revision.slice(0, 7), commitUrl(app, h.revision), `Commit : ${h.revision}`) : "",
                i === 0 ? el("span", { class: "acp-history__badge", text: "actuel" }) : "",
              ])
            )
          ),
        ])
      : "";

    return el("div", { class: "acp-deploy" }, [el("p", { class: "acp-deploy__title", text: "Déploiement" }), el("div", { class: "acp-deploy__grid" }, [facts, historyBlock])]);
  }

  function buildEnvRow({ app, env, project }, showProject) {
    const display = app.path || app.name;
    const services = servicesOf(app);
    const status = envStatus(app);
    const detailId = `acp-detail-${app.name}`;
    const argoHref = app.namespace
      ? `/applications/${encodeURIComponent(app.namespace)}/${encodeURIComponent(app.name)}`
      : `/applications/${encodeURIComponent(app.name)}`;

    const row = el("li", {
      class: "acp-env",
      "data-search": [app.name, app.path, project, app.versionFull, app.revision, ...app.urls, ...services.map((s) => s.name)].join(" ").toLowerCase(),
      "data-type": (env && ENV_FAMILY[env]) || "",
      "data-level": status.level,
      "data-app": app.name,
    });

    const toggleBtn = el("button", { type: "button", class: "acp-env__toggle", "aria-expanded": "false", "aria-controls": detailId }, [
      icon("chevron"),
      el("span", { class: "acp-env__name", text: display }),
    ]);
    const detail = el("div", { class: "acp-env__detail", id: detailId, role: "region", "aria-label": `Services de ${display}` });
    const toggle = (force) => {
      const open = typeof force === "boolean" ? force : !expanded.has(app.name);
      if (open) expanded.add(app.name);
      else expanded.delete(app.name);
      toggleBtn.setAttribute("aria-expanded", String(open));
      row.classList.toggle("acp-env--open", open);
      detail.inert = !open;
    };
    toggleBtn.addEventListener("click", () => toggle());
    rowToggles.set(app.name, toggle);

    const badges = el("div", { class: "acp-env__badges" }, [statusPill(status)]);
    if (env) badges.append(el("span", { class: `acp-type acp-type--${ENV_FAMILY[env] || env}`, text: ENV_TYPES[env] || env }));
    if (showProject) badges.append(el("span", { class: "acp-env__project" }, [avatar(project, "acp-avatar--xs"), project]));

    const deployCell = el("div", { class: "acp-env__deploy" });
    if (app.deployedAt) {
      deployCell.append(
        el("div", { class: "acp-env__when" }, [
          setTime(el("time", { class: "acp-env__time" }), app.deployedAt, ""),
          el("span", { class: "acp-env__date", text: DATE_COMPACT.format(app.deployedAt) }),
        ])
      );
    } else {
      deployCell.append(el("span", { class: "acp-muted", text: "Jamais déployé" }));
    }
    const refs = buildRefs(app);
    if (refs) deployCell.append(refs);

    detail.append(
      el("div", { class: "acp-env__detail-inner" }, [
        el("div", { class: "acp-svc-head", "aria-hidden": "true" }, [el("span", { text: "Service" }), el("span", { text: "URL" }), el("span", { text: "Logs" })]),
        el("ul", { class: "acp-svcs" }, services.map(buildServiceRow)),
        buildDeployPanel(app),
        el("div", { class: "acp-env__foot" }, [
          el("a", { class: "acp-btn acp-btn--sm acp-btn--ghost", href: argoHref }, [icon("grid"), el("span", { text: "Ouvrir dans ArgoCD" })]),
          el("span", { class: "acp-env__id", title: "Identifiant de l'application ArgoCD", text: app.name }),
        ]),
      ])
    );

    row.append(
      el("div", { class: "acp-env__main" }, [
        el("div", { class: "acp-env__cell acp-env__cell--name" }, [
          toggleBtn,
          badges,
          status.reasons.length && status.level !== "ok"
            ? el("p", { class: `acp-env__reason acp-env__reason--${status.level}`, title: status.reasons.map((r) => r.text + (r.detail ? ` : ${r.detail}` : "")).join("\n") }, [
                status.reasons[0].text + (status.reasons.length > 1 ? ` (+${status.reasons.length - 1})` : ""),
              ])
            : "",
        ]),
        el("div", { class: "acp-env__cell" }, [buildQuickLinks(services, toggle)]),
        el("div", { class: "acp-env__cell" }, [deployCell]),
      ]),
      detail
    );
    toggle(expanded.has(app.name));
    return row;
  }

  function tableHead() {
    return el("div", { class: "acp-thead", "aria-hidden": "true" }, [
      el("span", { text: "Environnement" }),
      el("span", { text: "Accès rapide" }),
      el("span", { text: "Dernier déploiement" }),
    ]);
  }

  function skeleton() {
    const bar = (w) => el("span", { class: "acp-skel", style: `width:${w}` });
    return el("section", { class: "acp-group", "aria-busy": "true", "aria-label": "Chargement des environnements" }, [
      el("div", { class: "acp-card" }, [
        tableHead(),
        el("ul", { class: "acp-table" }, ["62%", "48%", "70%", "55%"].map((w) =>
          el("li", { class: "acp-env acp-env--skel" }, [el("div", { class: "acp-env__main" }, [bar(w), bar("80%"), bar("40%")])])
        )),
      ]),
    ]);
  }

  function buildList() {
    if (!state.apps) {
      if (!state.error) return [skeleton()];
      return [
        el("div", { class: "acp-empty-state" }, [
          el("p", { class: "acp-empty-state__title", text: "Impossible de charger les environnements" }),
          el("p", { class: "acp-empty-state__text", text: "Votre session ArgoCD a peut-être expiré : passez par l'interface ArgoCD pour vous reconnecter." }),
        ]),
      ];
    }
    let items = [...state.apps.values()].map((app) => ({ app, env: envOf(app.path)?.env || null, project: projectOf(app) }));
    if (projectFilter) items = items.filter((i) => i.project === projectFilter);

    const rank = (env) => (env ? ENV_ORDER.indexOf(env) : ENV_ORDER.length);
    const byName = (a, b) => (a.app.path || a.app.name).localeCompare(b.app.path || b.app.name, "fr");
    const byRecent = (a, b) => b.app.deployedAt - a.app.deployedAt || byName(a, b);
    const card = (rows, showProject) =>
      el("div", { class: "acp-card" }, [tableHead(), el("ul", { class: "acp-table" }, rows.map((i) => buildEnvRow(i, showProject)))]);

    // La production est séparée du reste, dans sa propre zone en tête de liste
    const prod = items.filter((i) => i.env === "prod");
    const others = items.filter((i) => i.env !== "prod");
    const zones = [];

    if (prod.length) {
      prod.sort(sortMode === "recent" ? byRecent : (a, b) => a.project.localeCompare(b.project, "fr") || byName(a, b));
      zones.push(
        zone("prod", "Production", "shield", "Environnements utilisés par vos utilisateurs", [
          el("section", { class: "acp-group", "aria-label": "Production" }, [card(prod, !projectFilter)]),
        ])
      );
    }

    if (others.length) {
      let groups;
      if (sortMode === "recent") {
        others.sort(byRecent);
        groups = [el("section", { class: "acp-group", "aria-label": "Déployés récemment" }, [card(others, !projectFilter)])];
      } else {
        const byProject = new Map();
        for (const item of others) {
          if (!byProject.has(item.project)) byProject.set(item.project, []);
          byProject.get(item.project).push(item);
        }
        groups = [...byProject.entries()]
          .sort(([a], [b]) => a.localeCompare(b, "fr"))
          .map(([project, rows]) => {
            rows.sort((a, b) => rank(a.env) - rank(b.env) || byName(a, b));
            return el("section", { class: "acp-group", "aria-label": project }, [
              el("h3", { class: "acp-group__title" }, [avatar(project), el("span", { text: project }), el("span", { class: "acp-group__count", text: String(rows.length) })]),
              card(rows, false),
            ]);
          });
      }
      zones.push(zone("other", "Développement", "layers", "Dev, pré-production et environnements de branche", groups));
    }
    return zones;
  }

  function zone(kind, title, iconName, subtitle, groups) {
    const id = `acp-zone-${kind}`;
    return el("section", { class: `acp-zone acp-zone--${kind}`, "aria-labelledby": id }, [
      el("header", { class: "acp-zone__head" }, [
        el("span", { class: "acp-zone__icon", "aria-hidden": "true" }, [icon(iconName)]),
        el("div", { class: "acp-zone__titles" }, [
          el("h2", { class: "acp-zone__title", id }, [title, el("span", { class: "acp-zone__count" })]),
          el("p", { class: "acp-zone__subtitle", text: subtitle }),
        ]),
      ]),
      el("div", { class: "acp-zone__body" }, groups),
    ]);
  }

  function setText(node, text) {
    if (node.textContent !== text) node.textContent = text;
  }

  function applyFilter() {
    if (!ui) return;
    const raw = ui.search.value.trim();
    const q = raw.toLowerCase();
    let visible = 0;
    for (const group of ui.list.querySelectorAll(".acp-group:not([aria-busy])")) {
      let n = 0;
      for (const row of group.querySelectorAll(".acp-env")) {
        const match =
          (!typeFilter || row.dataset.type === typeFilter) &&
          (!statusFilter || row.dataset.level === "ko" || row.dataset.level === "warn") &&
          (!q || row.dataset.search.includes(q));
        row.hidden = !match;
        if (match) n++;
      }
      group.hidden = n === 0;
      visible += n;
    }
    for (const zoneEl of ui.list.querySelectorAll(".acp-zone")) {
      const n = zoneEl.querySelectorAll(".acp-env:not([hidden])").length;
      zoneEl.hidden = n === 0;
      setText(zoneEl.querySelector(".acp-zone__count"), String(n));
    }
    const empty = Boolean(state.apps) && visible === 0;
    ui.noResult.hidden = !empty;
    if (empty) {
      setText(ui.noResult.lastChild, raw ? `Rien ne correspond à « ${raw} ». Essayez un nom d'environnement, de service ou une partie d'URL.` : statusFilter ? "Aucun environnement à surveiller : tout est opérationnel." : "Aucun environnement pour ce filtre.");
    }
    if (state.apps) {
      const scope = projectFilter ? `dans ${projectFilter}` : `sur ${new Set([...state.apps.values()].map(projectOf)).size} projets`;
      setText(ui.subtitle, `${visible} environnement${visible > 1 ? "s" : ""} ${scope}`);
    } else {
      setText(ui.subtitle, state.error ? "" : "Chargement…");
    }
  }

  function renderConsole() {
    const onList = isListRoute();
    if (!onList && !ui) return;
    ui ??= buildConsole();
    const show = onList && view === "ui";
    ui.root.hidden = !show;
    ui.fab.hidden = !onList || show;
    document.documentElement.classList.toggle("acp-console-on", show);
    ui.refresh.classList.toggle("acp-spin", Boolean(state.pending));
    if (blockedScripts.length) {
      const n = blockedScripts.length;
      ui.security.hidden = false;
      ui.security.title = `Bloqués par la CSP de l'extension :\n${[...new Set(blockedScripts.map((b) => b.source))].join("\n")}`;
      setText(ui.security.lastChild, `${n} script${n > 1 ? "s" : ""} externe${n > 1 ? "s" : ""} bloqué${n > 1 ? "s" : ""}`);
    }
    for (const btn of ui.typeButtons) btn.setAttribute("aria-pressed", String(btn.dataset.value === typeFilter));
    for (const btn of ui.sortButtons) btn.setAttribute("aria-pressed", String(btn.dataset.value === sortMode));

    if (state.error && state.apps) {
      if (ui.updated.dataset.acpTs) delete ui.updated.dataset.acpTs;
      ui.updated.classList.add("acp-top__updated--error");
      setText(ui.updated, "Échec de l'actualisation");
    } else if (state.loadedAt && ui.updated.dataset.acpTs !== String(state.loadedAt)) {
      ui.updated.classList.remove("acp-top__updated--error");
      setTime(ui.updated, state.loadedAt, "Actualisé ");
    }
    if (!show) return;

    const sig = [
      sortMode,
      projectFilter,
      state.apps ? "" : state.error ? "error" : "loading",
      ...[...(state.apps?.values() || [])].map((a) =>
        [
          a.name, a.path, a.health, a.sync, a.operationPhase, a.deployedAt, a.version, a.revision,
          a.urls.join(" "), a.workloads.map((w) => w.name).join(" "),
          a.unhealthy.map((r) => r.name + r.status).join(" "), a.conditions.map((c) => c.type).join(" "),
        ].join("|")
      ),
    ].join("\n");
    if (ui.list.dataset.sig === sig) return;
    ui.list.dataset.sig = sig;
    renderProjects();
    setText(ui.crumb, projectFilter || "Tous les projets");
    rowToggles.clear();
    renderOverview();
    ui.list.replaceChildren(...buildList());
    applyFilter();
  }

  // « / » place le focus dans la recherche
  function onSlash(e) {
    if (e.key !== "/" || !ui || ui.root.hidden) return;
    if (e.target.closest?.("input, textarea, select, [contenteditable]")) return;
    e.preventDefault();
    ui.search.focus();
  }
  document.addEventListener("keydown", onSlash);

  let rafId = 0;
  function render() {
    rafId = 0;
    ensureFresh();
    try {
      renderConsole();
      renderTiles();
      renderListRows();
      renderDetail();
    } catch (e) {
      console.warn("[Argo CD Pro Max]", e);
    }
  }

  function scheduleRender() {
    if (!rafId) rafId = requestAnimationFrame(render);
  }

  // Écran d'accueil : fondu entrant, barre de progression, fondu sortant après SPLASH_MS.
  // Un clic ou Échap le ferme plus tôt.
  function showSplash() {
    if (!SPLASH_MS) return;
    const splash = el("div", { class: "acp-splash", role: "status", "aria-live": "polite" }, [
      el("span", { class: "acp-splash__blob acp-splash__blob--1", "aria-hidden": "true" }),
      el("span", { class: "acp-splash__blob acp-splash__blob--2", "aria-hidden": "true" }),
      el("div", { class: "acp-splash__inner" }, [
        el("span", { class: "acp-splash__mark", "aria-hidden": "true" }, [
          el("span", { class: "acp-splash__ring" }),
          el("span", { class: "acp-splash__ring acp-splash__ring--2" }),
          el("span", { class: "acp-splash__logo", text: "A+" }),
        ]),
        el("p", { class: "acp-splash__brand", text: "Argo CD Pro Max" }),
        el("p", { class: "acp-splash__title", text: "Chargement de l'extension" }),
        el("p", { class: "acp-splash__subtitle" }, [
          "Argo CD… ",
          el("span", { class: "acp-splash__shine", text: "Mais en plus joli" }),
          el("span", { class: "acp-splash__emoji", role: "img", "aria-label": "étincelles", text: "✨" }),
        ]),
        el("span", { class: "acp-splash__bar", "aria-hidden": "true" }, [el("span", { class: "acp-splash__progress" })]),
      ]),
    ]);
    splash.style.setProperty("--acp-splash-ms", `${SPLASH_MS}ms`);
    const onKey = (e) => {
      if (e.key === "Escape") close();
    };
    const close = () => {
      if (splash.classList.contains("acp-splash--out")) return;
      document.removeEventListener("keydown", onKey);
      splash.classList.add("acp-splash--out");
      setTimeout(() => splash.remove(), 450);
    };
    splash.addEventListener("click", close);
    document.addEventListener("keydown", onKey);
    document.body.append(splash);
    setTimeout(close, SPLASH_MS);
  }
  showSplash();

  // Rafraîchissement automatique (les données sont rechargées au plus toutes les CACHE_TTL_MS)
  setInterval(() => {
    if (!document.hidden) scheduleRender();
  }, AUTO_REFRESH_MS);

  document.documentElement.classList.toggle("acp-skin-sidebar", SKIN_NATIVE_SIDEBAR);
  document.documentElement.classList.toggle("acp-skin-buttons", SKIN_NATIVE_BUTTONS);
  document.documentElement.classList.toggle("acp-skin-tree", SKIN_RESOURCE_TREE);
  new MutationObserver(scheduleRender).observe(document.body, { childList: true, subtree: true });
  document.addEventListener("visibilitychange", scheduleRender);
  scheduleRender();
})();
