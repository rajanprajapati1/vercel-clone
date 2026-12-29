import http from "node:http";
import crypto from "node:crypto";
import fsp from "node:fs/promises";
import path from "node:path";
import { getDataDir, readDb, writeDb } from "./db.js";
import { activateDeployment, logBus, readLogFile, runBuild } from "./builder.js";
import { startPoller } from "./poller.js";

const PORT = Number(process.env.API_PORT || process.env.PORT || 3000);
const PUBLIC_PORT = Number(process.env.PUBLIC_PORT || 8000);
const WEBHOOK_SECRET = process.env.WEBHOOK_SECRET || "";

function sendJson(res, status, data) {
  const body = JSON.stringify(data, null, 2);
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Content-Length": Buffer.byteLength(body)
  });
  res.end(body);
}

function normalizeRepo(url) {
  return String(url || "")
    .trim()
    .toLowerCase()
    .replace(/\.git$/, "")
    .replace(/\/+$/, "");
}

function readRawBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on("data", chunk => {
      size += chunk.length;
      if (size > 2 * 1024 * 1024) {
        reject(new Error("Payload too large"));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => resolve(Buffer.concat(chunks)));
    req.on("error", reject);
  });
}

function readBody(req) {
  return readRawBody(req).then(buf => {
    const text = buf.toString("utf8").trim();
    if (!text) return {};
    try {
      return JSON.parse(text);
    } catch {
      throw new Error("Invalid JSON body");
    }
  });
}

function slugify(name) {
  return String(name || "")
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, "-")
    .replace(/-{2,}/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 40);
}

function makeId(prefix) {
  return `${prefix}_${crypto.randomBytes(5).toString("hex")}`;
}

function sanitizeProject(project, deployments) {
  const projDeps = deployments
    .filter(d => d.projectId === project.id)
    .sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  return {
    ...project,
    url: `http://${project.slug}.localhost:${PUBLIC_PORT}`,
    latestDeployment: projDeps[0] || null,
    deploymentCount: projDeps.length
  };
}

const server = http.createServer(async (req, res) => {
  try {
    const parsedUrl = new URL(req.url || "/", `http://${req.headers.host || `localhost:${PORT}`}`);
    const pathname = parsedUrl.pathname;
    const method = req.method || "GET";

    if (pathname === "/api/health" && method === "GET") {
      return sendJson(res, 200, { ok: true, service: "vercel-clone-api", publicPort: PUBLIC_PORT });
    }

    // GitHub push webhook: POST /api/webhooks/github
    if (pathname === "/api/webhooks/github" && method === "POST") {
      const raw = await readRawBody(req);
      if (WEBHOOK_SECRET) {
        const sig = String(req.headers["x-hub-signature-256"] || "");
        const expected = "sha256=" + crypto.createHmac("sha256", WEBHOOK_SECRET).update(raw).digest("hex");
        const okSig = sig.length === expected.length &&
          crypto.timingSafeEqual(Buffer.from(sig), Buffer.from(expected));
        if (!okSig) return sendJson(res, 401, { error: "Invalid webhook signature" });
      }
      const event = String(req.headers["x-github-event"] || "push");
      if (event === "ping") return sendJson(res, 200, { ok: true, pong: true });
      if (event !== "push") return sendJson(res, 200, { ok: true, ignored: event });

      let payload = {};
      try { payload = JSON.parse(raw.toString("utf8") || "{}"); } catch {
        return sendJson(res, 400, { error: "Invalid JSON payload" });
      }
      const ref = String(payload.ref || "");
      const branch = ref.startsWith("refs/heads/") ? ref.slice("refs/heads/".length) : "";
      const repoUrls = [
        normalizeRepo(payload.repository?.clone_url),
        normalizeRepo(payload.repository?.html_url)
      ].filter(Boolean);
      const sha = String(payload.after || "");

      const db = await readDb();
      const matched = db.projects.filter(p =>
        repoUrls.includes(normalizeRepo(p.repoUrl)) &&
        (!branch || (p.branch || "main") === branch)
      );
      const triggered = [];
      for (const p of matched) {
        if (sha) p.lastCommitSha = sha;
        const deployment = {
          id: makeId("dpl"),
          projectId: p.id,
          projectSlug: p.slug,
          status: "queued",
          trigger: "webhook",
          commitSha: sha ? sha.slice(0, 7) : null,
          url: `http://${p.slug}.localhost:${PUBLIC_PORT}`,
          createdAt: new Date().toISOString(),
          finishedAt: null,
          error: null
        };
        db.deployments.push(deployment);
        triggered.push({ project: p.slug, deploymentId: deployment.id });
        runBuild({ project: p, deployment });
      }
      if (triggered.length) await writeDb(db);
      return sendJson(res, 200, { ok: true, triggered });
    }

    // List projects
    if (pathname === "/api/projects" && method === "GET") {
      const db = await readDb();
      return sendJson(res, 200, {
        projects: db.projects.map(p => sanitizeProject(p, db.deployments))
      });
    }

    // Create project
    if (pathname === "/api/projects" && method === "POST") {
      const body = await readBody(req);
      const name = String(body.name || "").trim();
      const repoUrl = String(body.repoUrl || "").trim();
      if (!name || !repoUrl) {
        return sendJson(res, 400, { error: "name and repoUrl are required" });
      }
      if (!/^https?:\/\//i.test(repoUrl)) {
        return sendJson(res, 400, { error: "repoUrl must start with http:// or https://" });
      }
      const slug = slugify(body.slug || name);
      if (!slug) {
        return sendJson(res, 400, { error: "Could not derive valid slug" });
      }

      const db = await readDb();
      if (db.projects.some(p => p.slug === slug)) {
        return sendJson(res, 409, { error: `Project slug "${slug}" already exists` });
      }

      const project = {
        id: makeId("prj"),
        name,
        slug,
        repoUrl,
        branch: String(body.branch || "main").trim() || "main",
        installCommand: String(body.installCommand || "npm install").trim(),
        buildCommand: String(body.buildCommand || "npm run build").trim(),
        outputDir: String(body.outputDir || "").trim(),
        env: body.env && typeof body.env === "object" ? body.env : {},
        autoDeploy: body.autoDeploy !== false,
        lastCommitSha: null,
        activeDeploymentId: null,
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString()
      };
      db.projects.push(project);
      await writeDb(db);

      let deployment = null;
      if (body.deployNow !== false) {
        deployment = {
          id: makeId("dpl"),
          projectId: project.id,
          projectSlug: project.slug,
          status: "queued",
          trigger: "manual",
          url: `http://${project.slug}.localhost:${PUBLIC_PORT}`,
          createdAt: new Date().toISOString(),
          finishedAt: null,
          error: null
        };
        db.deployments.push(deployment);
        await writeDb(db);
        runBuild({ project, deployment });
      }

      return sendJson(res, 201, {
        project: sanitizeProject(project, db.deployments),
        deployment
      });
    }

    // Project routes: /api/projects/:id...
    const projectMatch = pathname.match(/^\/api\/projects\/([^/]+)(?:\/(deploy|deployments|env|rollback|settings))?$/);
    if (projectMatch) {
      const idOrSlug = decodeURIComponent(projectMatch[1]);
      const action = projectMatch[2] || "";
      const db = await readDb();
      const project = db.projects.find(p => p.id === idOrSlug || p.slug === idOrSlug);
      if (!project) return sendJson(res, 404, { error: "Project not found" });

      if (!action && method === "GET") {
        const deployments = db.deployments
          .filter(d => d.projectId === project.id)
          .sort((a, b) => b.createdAt.localeCompare(a.createdAt));
        return sendJson(res, 200, { project: sanitizeProject(project, db.deployments), deployments });
      }

      if (!action && method === "DELETE") {
        db.projects = db.projects.filter(p => p.id !== project.id);
        const removedDeps = db.deployments.filter(d => d.projectId === project.id);
        db.deployments = db.deployments.filter(d => d.projectId !== project.id);
        await writeDb(db);
        await fsp.rm(path.join(getDataDir(), "deployments", project.slug), { recursive: true, force: true }).catch(() => {});
        for (const d of removedDeps) {
          await fsp.rm(path.join(getDataDir(), "logs", `${d.id}.log`), { force: true }).catch(() => {});
        }
        return sendJson(res, 200, { ok: true, deleted: project.slug });
      }

      if (action === "deploy" && method === "POST") {
        const deployment = {
          id: makeId("dpl"),
          projectId: project.id,
          projectSlug: project.slug,
          status: "queued",
          trigger: "manual",
          url: `http://${project.slug}.localhost:${PUBLIC_PORT}`,
          createdAt: new Date().toISOString(),
          finishedAt: null,
          error: null
        };
        db.deployments.push(deployment);
        await writeDb(db);
        runBuild({ project, deployment });
        return sendJson(res, 202, { deployment });
      }

      if (action === "deployments" && method === "GET") {
        const deployments = db.deployments
          .filter(d => d.projectId === project.id)
          .sort((a, b) => b.createdAt.localeCompare(a.createdAt));
        return sendJson(res, 200, { deployments });
      }

      if (action === "env" && method === "PUT") {
        const body = await readBody(req);
        if (!body.env || typeof body.env !== "object") {
          return sendJson(res, 400, { error: "env object is required" });
        }
        project.env = body.env;
        project.updatedAt = new Date().toISOString();
        await writeDb(db);
        return sendJson(res, 200, { project: sanitizeProject(project, db.deployments) });
      }

      if (action === "settings" && method === "PUT") {
        const body = await readBody(req);
        if (typeof body.autoDeploy === "boolean") project.autoDeploy = body.autoDeploy;
        if (typeof body.branch === "string" && body.branch.trim()) project.branch = body.branch.trim();
        project.updatedAt = new Date().toISOString();
        await writeDb(db);
        return sendJson(res, 200, { project: sanitizeProject(project, db.deployments) });
      }

      if (action === "rollback" && method === "POST") {
        const body = await readBody(req);
        const targetDep = db.deployments.find(
          d => d.projectId === project.id && d.id === body.deploymentId && d.status === "ready"
        );
        if (!targetDep) {
          return sendJson(res, 404, { error: "Ready deployment not found" });
        }
        await activateDeployment(project.slug, targetDep.id);
        project.activeDeploymentId = targetDep.id;
        project.updatedAt = new Date().toISOString();
        await writeDb(db);
        return sendJson(res, 200, { ok: true, activeDeploymentId: targetDep.id });
      }
    }

    // Deployment logs (REST & SSE): /api/deployments/:id/logs
    const logsMatch = pathname.match(/^\/api\/deployments\/([^/]+)\/logs$/);
    if (logsMatch && method === "GET") {
      const deploymentId = decodeURIComponent(logsMatch[1]);
      const db = await readDb();
      const deployment = db.deployments.find(d => d.id === deploymentId);
      if (!deployment) return sendJson(res, 404, { error: "Deployment not found" });

      if (parsedUrl.searchParams.get("stream") === "1") {
        res.writeHead(200, {
          "Content-Type": "text/event-stream",
          "Cache-Control": "no-cache",
          "Connection": "keep-alive"
        });
        const existing = await readLogFile(deploymentId);
        if (existing) {
          for (const line of existing.split(/\r?\n/)) {
            if (line) res.write(`data: ${JSON.stringify({ line })}\n\n`);
          }
        }
        if (deployment.status === "ready" || deployment.status === "failed") {
          res.write(`event: end\ndata: ${JSON.stringify({ status: deployment.status })}\n\n`);
          return res.end();
        }
        const onLine = chunk => {
          if (chunk.startsWith("__END__:")) {
            const status = chunk.slice("__END__:".length);
            res.write(`event: end\ndata: ${JSON.stringify({ status })}\n\n`);
            cleanup();
            return res.end();
          }
          for (const line of chunk.split(/\r?\n/)) {
            if (line) res.write(`data: ${JSON.stringify({ line })}\n\n`);
          }
        };
        const cleanup = () => logBus.off(deploymentId, onLine);
        logBus.on(deploymentId, onLine);
        req.on("close", cleanup);
        return;
      }

      const logs = await readLogFile(deploymentId);
      return sendJson(res, 200, { deployment, logs });
    }

    return sendJson(res, 404, { error: "API route not found", path: pathname });
  } catch (err) {
    console.error("[api] error:", err);
    return sendJson(res, 500, { error: err.message || "Internal API error" });
  }
});

server.listen(PORT, "0.0.0.0", () => {
  console.log(`[api] Listening on http://0.0.0.0:${PORT}`);
  startPoller();
});
