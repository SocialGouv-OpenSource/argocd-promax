# Argo CD Pro Max

Extension Chrome (Manifest V3, JavaScript sans dépendance ni build) qui ajoute à
[Argo CD](https://argo-cd.readthedocs.io/) une console de supervision claire et simple.

> Projet non officiel, sans lien avec le projet Argo CD ni avec la CNCF.

## Fonctionnalités

- **Console** sur la page `/applications` :
  - environnements nommés d'après leur `path` (plus lisible que le nom technique) ;
  - zones **Production** (mise en valeur) et **Développement** ;
  - filtres par projet et par type, tri par projet ou par date, recherche (`/`).
- **Supervision** :
  - indicateurs : production et développement en ligne, à surveiller, déployés sur 24 h ;
  - bloc « À surveiller » : application dégradée, déploiement en échec avec son message, désynchronisation Git,
    ressource en erreur ;
  - statut par environnement et par service ;
  - rafraîchissement toutes les 30 s.
- **Accès rapide** : un bouton par URL exposée (`status.summary.externalURLs`), copie en un clic, autres chemins.
- **Déploiement** : date, déclencheur, tag d'image, commit, dépôt gitops et historique, avec liens GitHub / GitLab.
- **Logs** : un bouton par workload vers Grafana Logs Drilldown (Loki), filtré par service et namespace.
- **Interface Argo CD** :
  - URLs sur les tuiles et la page détail ;
  - champs masqués ;
  - thème clair forcé et habillage (barre latérale, boutons, arbre de ressources), tout désactivable.
- **Sécurité** : CSP `script-src 'self'` imposée aux pages Argo CD (scripts externes et inline bloqués), avec un
  signalement des blocages.

## Installation

1. Téléchargez ou clonez ce dépôt.
2. Ouvrez `chrome://extensions`, activez le **Mode développeur**, puis cliquez sur **Charger l'extension non
   empaquetée** et choisissez le dossier.
3. La page de réglages s'ouvre : saisissez l'URL de votre Argo CD, enregistrez, puis acceptez l'accès au site.
   Rechargez l'onglet Argo CD.

Les réglages se rouvrent en cliquant sur l'icône de l'extension.

## Configuration

Tout se règle dans la page d'options ; rien n'est codé en dur. La configuration reste dans le navigateur
(`chrome.storage.local`) et peut s'exporter / s'importer en JSON pour la partager **hors du dépôt**.

| Réglage | Rôle |
|---|---|
| URL d'Argo CD | seul site où l'extension s'active (permission demandée à l'enregistrement) |
| Grafana Logs Drilldown | URL `…/a/grafana-lokiexplore-app/explore`, UID de la source Loki, label du namespace |
| Projets | noms lisibles des services, workloads (logs) et dépôt de code par projet (JSON, voir ci-dessous) |
| Instances GitLab | hôtes GitLab auto-hébergés, pour des liens `/-/commit/` |
| Affichage et sécurité | thème clair, CSP, habillage, écran d'accueil, champs masqués |

### JSON des projets

Un projet correspond à la base du `path` Argo CD : `shop-dev`, `shop-preprod`, `shop-prod` forment le projet
`shop`. L'environnement est déduit du suffixe `-dev`, `-recette`, `-staging`, `-preprod` ou `-prod`.

```json
{
  "shop": {
    "repo": "https://github.com/example-org/shop",
    "services": {
      "": { "name": "Boutique", "hint": "Site public", "icon": "monitor", "group": "apps", "order": 1 },
      "admin": { "name": "Back-office", "icon": "shield", "group": "apps", "order": 2 },
      "api": { "name": "API", "icon": "code", "group": "api", "order": 10 }
    },
    "workloads": {
      "web": { "name": "Boutique", "service": "", "order": 1 },
      "api": { "name": "API", "service": "api", "order": 10 },
      "worker": { "name": "Tâches planifiées", "icon": "clock", "order": 20 }
    }
  }
}
```

- **Clé d'un service** : 1er segment du nom d'hôte sans le suffixe `-<path>`. Par exemple, `admin-shop-dev.example.com`
  devient `admin`, et `""` désigne le nom d'hôte racine.
- **Clé d'un workload** : nom du Deployment / StatefulSet / CronJob, c'est-à-dire `service_name` dans Loki.
- **`service`** : rattache les logs d'un workload à un service exposé.
- **Icônes** : `monitor`, `users`, `shield`, `chart`, `code`, `mail`, `database`, `clock`, `box`.
- **Groupes** : `apps`, `api`, `tools`, `other`.
- **`repo`** : dépôt de code. Un tag d'image `sha-<commit>` mène au commit, et `v1.2.3` à la release ou au tag.

## Sécurité et confidentialité

- **Accès limité** : l'extension ne s'injecte que sur l'URL configurée, après accord explicite de l'utilisateur
  (`optional_host_permissions`).
- **Aucun appel externe** : une seule requête `GET /api/v1/applications` en same-origin, avec la session Argo CD.
- **Pas de télémétrie, pas de dépendance, pas de build.**
- **CSP** : la règle (`declarativeNetRequest`) remplace l'en-tête `Content-Security-Policy` des pages Argo CD par
  `script-src 'self'; worker-src 'self' blob:; object-src 'none'; base-uri 'self'; frame-ancestors 'self'`.
  Elle ne bloque pas les scripts des **autres extensions**. Pour cela, réglez leur « Accès au site » dans
  `chrome://extensions`, ou utilisez la politique Chrome `ExtensionSettings` → `runtime_blocked_hosts`.
- **En cas de casse** (page blanche, éditeur YAML), décochez « Bloquer les scripts externes » dans les réglages.

## Développement

```bash
python3 dev/server.py . 8765
```

Ouvrez <http://127.0.0.1:8765/applications> : la console s'affiche avec des données fictives (`dev/index.html`
fournit la configuration de démonstration).

| Fichier | Rôle |
|---|---|
| `manifest.json` | permissions : `storage`, `scripting`, `declarativeNetRequest`, accès au site optionnel |
| `background.js` | enregistre les scripts et la règle CSP pour l'instance configurée |
| `options.html`, `options.js`, `options.css` | page de réglages |
| `content.js` | données, console, enrichissement des pages Argo CD |
| `theme.js` | thème clair forcé (avant le chargement d'Argo CD) |
| `console.css`, `styles.css` | styles de la console et de l'habillage d'Argo CD |
| `dev/` | banc de prévisualisation (données fictives) |

## Limites

- Sélecteurs CSS relevés sur Argo CD v3.5 : une montée de version peut casser l'habillage. Les erreurs sont
  préfixées `[Argo CD Pro Max]` dans la console.
- La préférence de thème (`localStorage["view-preferences"]`) et le label Loki `namespace` dépendent de votre
  installation.
