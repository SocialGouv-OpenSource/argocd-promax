/* Argo CD Pro Max — service worker.
 * Enregistre les scripts et la règle CSP uniquement pour l'instance Argo CD configurée dans les options,
 * et seulement si l'utilisateur a accordé l'accès à ce site.
 */
const SCRIPT_IDS = ["acp-theme", "acp-main"];
const CSP_RULE_ID = 1;
// Seuls les scripts servis par Argo CD s'exécutent (pas d'autre domaine, pas d'inline, pas d'eval)
const CSP = "script-src 'self'; worker-src 'self' blob:; object-src 'none'; base-uri 'self'; frame-ancestors 'self'";

async function apply() {
  const { config = {} } = await chrome.storage.local.get("config");

  const registered = await chrome.scripting.getRegisteredContentScripts({ ids: SCRIPT_IDS });
  if (registered.length) await chrome.scripting.unregisterContentScripts({ ids: registered.map((s) => s.id) });
  await chrome.declarativeNetRequest.updateDynamicRules({ removeRuleIds: [CSP_RULE_ID] });

  let url;
  try {
    url = new URL(config.argoUrl);
  } catch {
    return; // pas encore configuré
  }
  const pattern = `${url.origin}/*`;
  if (!(await chrome.permissions.contains({ origins: [pattern] }))) return;

  const scripts = [
    { id: "acp-main", matches: [pattern], js: ["content.js"], css: ["styles.css", "console.css"], runAt: "document_idle" },
  ];
  if (config.forceLightTheme !== false) {
    scripts.unshift({ id: "acp-theme", matches: [pattern], js: ["theme.js"], runAt: "document_start" });
  }
  await chrome.scripting.registerContentScripts(scripts);

  if (config.blockExternalScripts !== false) {
    await chrome.declarativeNetRequest.updateDynamicRules({
      addRules: [
        {
          id: CSP_RULE_ID,
          priority: 1,
          action: {
            type: "modifyHeaders",
            responseHeaders: [{ header: "Content-Security-Policy", operation: "set", value: CSP }],
          },
          condition: { requestDomains: [url.hostname], resourceTypes: ["main_frame", "sub_frame"] },
        },
      ],
    });
  }
}

chrome.runtime.onInstalled.addListener((details) => {
  apply();
  if (details.reason === "install") chrome.runtime.openOptionsPage();
});
chrome.runtime.onStartup.addListener(apply);
chrome.storage.onChanged.addListener((changes, area) => {
  if (area === "local" && changes.config) apply();
});
chrome.permissions.onAdded.addListener(apply);
chrome.permissions.onRemoved.addListener(apply);
chrome.action.onClicked.addListener(() => chrome.runtime.openOptionsPage());
