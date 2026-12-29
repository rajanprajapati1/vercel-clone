# Vercel Clone (Local Docker + Reverse Proxy)

A self-hosted **Vercel-like deployment platform** with a custom **reverse proxy**, **Docker build runner**, **auto-deploy on `git push`**, and a built-in **stream/CORS proxy** — using **zero external npm packages**.

---

## What It Does
- **Deploys Git repos** (plain HTML/CSS/JS, Vite, React, etc.) inside isolated Docker containers.
- **Gives every app its own URL** like `http://my-app.localhost:8000` (no DNS setup needed).
- **Auto-deploys when you push code** (checks GitHub every 30 seconds — no ngrok required — plus optional GitHub webhook).
- **Streams live build logs**, supports **one-click rollbacks**, and lets you manage **environment variables**.
- **Includes a Stream / CORS reverse proxy** at `/proxy?url=...` with `Range` seeking and HLS (`.m3u8`) rewriting.

---

## Prerequisites
You only need **Docker** (with Docker Compose) installed and running.

Verify in your terminal:
```bash
docker --version
docker compose version
```

---

## Quick Start (3 Steps)

1. **Go to the project folder:**
   ```bash
   cd /mnt/1A4427B3777C2662/projects/vercel-clone
   ```

2. **(Optional) Copy environment settings:**
   ```bash
   cp .env.example .env
   ```
   Defaults already work out of the box on port `8000`.

3. **Build and start everything:**
   ```bash
   docker compose up -d --build
   ```

Now open **http://localhost:8000** in your browser!  
You should see a green **`API online`** badge in the top right.

---

## Deploy Your First App

1. Click **+ New Project**.
2. Fill in:
   - **Project Name:** e.g. `My Portfolio`
   - **Subdomain Slug:** e.g. `portfolio` *(blank auto-generates from the name)*
   - **Git Repository URL:** any public `https://github.com/user/repo.git`
   - **Branch:** `main` (or `master`)
   - **Output Directory:** leave blank for auto-detection (`dist` if `package.json` exists, or `.` for plain HTML repos)
   - **Install / Build Command:** defaults are `npm install` and `npm run build` (automatically skipped for plain HTML repos)
   - **Auto-deploy on push:** keep checked to rebuild automatically on new commits
3. Click **Create & Deploy**.
4. Watch the **Build Logs** tab stream live until the status turns **`ready`**.
5. Click **`http://portfolio.localhost:8000`** to open your live app!

---

## Auto-Deploy on `git push`

### Option A: Automatic Git Poller *(Works Locally, No Setup)*
- Enabled by default for every project.
- Checks `git ls-remote` every **30 seconds** (`POLL_INTERVAL_SECONDS` in `.env`).
- When you push a new commit to the configured branch, it automatically pulls, rebuilds in Docker, and updates the live URL.
- You can toggle this per project in the **Git & Auto-Deploy** tab.

### Option B: GitHub Webhook *(Instant Push Triggers)*
If your server is publicly reachable (via a domain, VPS, or tunnel):
1. In your GitHub repo go to **Settings → Webhooks → Add webhook**.
2. **Payload URL:** `http://<your-host>:8000/api/webhooks/github`
3. **Content type:** `application/json`
4. **Secret:** match `WEBHOOK_SECRET` in your `.env` (optional but recommended).
5. Choose **Just the push event** and save.

---

## Rollbacks & Environment Variables
- **Rollback:** Open a project → **Deployments** tab → click **Rollback** on any previous `ready` deployment. It switches live traffic instantly.
- **Environment Variables:** Open a project → **Environment Variables** tab → add `KEY=VALUE` lines → **Save Env Vars** → click **Deploy** to apply them.

---

## Built-In Stream / CORS Reverse Proxy

Use the **Stream Proxy** button in the dashboard or call `/proxy` directly:

```text
http://localhost:8000/proxy?url=https://example.com/
```

For HLS (`.m3u8`) or MP4 streams that require a `Referer` header:
```text
http://localhost:8000/proxy?url=https://example.com/master.m3u8&referer=https://example.com/
```

To restrict which hostnames `/proxy` is allowed to fetch, set `PROXY_ALLOW_HOSTS` in `.env` (e.g. `PROXY_ALLOW_HOSTS=example.com,cdn.example.com`).

---

## Project Structure

```text
vercel-clone/
├── docker-compose.yml       # Starts proxy (:8000) and api (:3000)
├── .env.example             # Optional configuration
├── proxy/                   # Custom reverse proxy (subdomains, static files, /proxy)
│   ├── Dockerfile
│   └── server.js
├── api/                     # Control API, Docker build runner, Git auto-poller
│   ├── Dockerfile
│   └── src/
│       ├── server.js        # REST API, SSE logs, GitHub webhook
│       ├── builder.js       # Runs git clone + build inside Docker
│       ├── poller.js        # Auto-deploy Git remote poller
│       └── db.js            # Lightweight JSON data store
├── dashboard/               # Dark-mode web dashboard UI
│   ├── index.html
│   ├── styles.css
│   └── app.js
└── data/                    # Auto-created: deployments, logs, and db.json
```

---

## Common Commands

```bash
# Check running containers
docker compose ps

# View live logs
docker compose logs -f

# Rebuild after code changes
docker compose up -d --build

# Stop everything
docker compose down
```

### Quick Health Checks
```bash
curl http://localhost:8000/healthz
curl http://localhost:8000/api/health
```

---

## Troubleshooting

- **`API offline` badge:** Run `docker compose ps` and `docker compose logs api` to check if the `api` container restarted or errored.
- **Port `8000` already in use:** Change `PORT=8080` in `.env` and run `docker compose up -d`.
- **Subdomain `my-app.localhost:8000` doesn't open:** Modern Chrome/Brave/Firefox resolve `*.localhost` automatically. Also verify the project has at least one `ready` deployment.
- **Build fails with output directory not found:** Open the project's **Build Logs** tab, check what folder your build created (e.g. `dist`, `build`, `out`, or `.`), and set **Output Directory** accordingly.
