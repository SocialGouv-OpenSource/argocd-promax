"""Banc de prévisualisation Argo CD Pro Max : sert la console avec des données FICTIVES.

Usage (depuis la racine du dépôt) : python3 dev/server.py . 8765
puis ouvrir http://127.0.0.1:8765/applications
"""
import http.server, json, os, sys, time

EXT = sys.argv[1]
PORT = int(sys.argv[2]) if len(sys.argv) > 2 else 8765
now = time.time()


def iso(ago):
    return time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime(now - ago))


def app(name, path, health, ago, version, hosts, workloads, sub=(), sync="Synced", phase="Succeeded", message="", broken=()):
    base = "preview.example.test"
    urls = [f"https://{h}.{base}/" for h in hosts] + [f"https://{h}.{base}{p}" for h, p in sub]
    return {
        "metadata": {"name": name, "namespace": "argocd"},
        "spec": {
            "source": {"path": path, "repoURL": "https://gitlab.example.test/infra/gitops.git", "targetRevision": "main"},
            "destination": {"namespace": f"ns-{path}"},
        },
        "status": {
            "health": {"status": health},
            "sync": {"status": sync},
            "history": [{"deployedAt": iso(ago + k * 86400 * 1.7), "revision": f"{k}a1b2c3d4e5f6a7b8c9d0e1f2a3b4c5d6e7f8a9"} for k in range(4, -1, -1)],
            "operationState": {"operation": {"initiatedBy": {"automated": True}}, "finishedAt": iso(ago), "phase": phase, "message": message},
            "summary": {"externalURLs": urls, "images": [f"ghcr.io/example-org/shop/{w}:{version}" for w in workloads]},
            "resources": [
                {"kind": "Deployment", "name": w, "namespace": f"ns-{path}",
                 "health": ({"status": "Degraded", "message": f'Deployment "{w}" exceeded its progress deadline'} if w in broken else {"status": "Healthy"})}
                for w in workloads
            ],
        },
    }


SHOP_W = ["web", "admin", "api", "worker", "mailpit"]


def shop(path, name, health, ago, version, **kw):
    return app(name, path, health, ago, version,
               [path, f"admin-{path}", f"api-{path}", f"mailpit-{path}"], SHOP_W, [(f"api-{path}", "/health")], **kw)


APPS = {"items": [
    shop("shop-dev", "env-shop-dev", "Healthy", 2 * 3600, "sha-0123456789abcdef0123456789abcdef01234567"),
    shop("shop-preprod", "env-shop-preprod", "Progressing", 26 * 3600, "v2.4.0"),
    shop("shop-prod", "env-shop-prod", "Healthy", 5 * 86400, "v2.3.1"),
    app("env-blog-dev", "blog-dev", "Degraded", 900, "sha-9f8e7d6", ["blog-dev", "api-blog-dev"], ["web", "api"],
        phase="Failed", message='one or more objects failed to apply: Job.batch "migrate" is invalid', broken=("api",)),
    app("env-blog-prod", "blog-prod", "Healthy", 9 * 86400, "v1.8.0", ["blog-prod", "api-blog-prod"], ["web", "api"]),
    app("env-docs-feat-search", "docs-feat-search", "Healthy", 40 * 60, "sha-1234abc", ["docs-feat-search"], ["app"]),
]}

HTML = open(os.path.join(os.path.dirname(os.path.abspath(__file__)), "index.html")).read()


class Handler(http.server.SimpleHTTPRequestHandler):
    def log_message(self, *args):
        pass

    def send(self, body, ctype):
        data = body.encode() if isinstance(body, str) else body
        self.send_response(200)
        self.send_header("Content-Type", ctype)
        self.send_header("Cache-Control", "no-store")
        self.end_headers()
        self.wfile.write(data)

    def do_GET(self):
        path = self.path.split("?")[0]
        if path.startswith("/api/v1/applications"):
            return self.send(json.dumps(APPS), "application/json")
        if path.startswith("/ext/"):
            f = os.path.join(EXT, os.path.basename(path))
            return self.send(open(f, "rb").read(), "text/css" if f.endswith(".css") else "application/javascript")
        return self.send(HTML, "text/html; charset=utf-8")


http.server.ThreadingHTTPServer(("127.0.0.1", PORT), Handler).serve_forever()
