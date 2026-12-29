import { execFile } from "node:child_process";
import crypto from "node:crypto";
import { readDb, writeDb } from "./db.js";
import { runBuild } from "./builder.js";

const POLL_INTERVAL_MS = Math.max(10, Number(process.env.POLL_INTERVAL_SECONDS || 30)) * 1000;
const PUBLIC_PORT = Number(process.env.PUBLIC_PORT || 8000);

function getRemoteSha(repoUrl, branch) {
  return new Promise((resolve, reject) => {
    execFile(
      "git",
      ["ls-remote", repoUrl, `refs/heads/${branch}`],
      { timeout: 15000 },
      (err, stdout) => {
        if (err) return reject(err);
        const line = stdout.trim().split(/\r?\n/)[0] || "";
        const sha = line.split(/\s+/)[0] || "";
        resolve(sha || null);
      }
    );
  });
}

let polling = false;

async function pollOnce() {
  if (polling) return;
  polling = true;
  try {
    const db = await readDb();
    for (const project of db.projects) {
      if (project.autoDeploy === false) continue;
      // Skip if a build is already running for this project
      const busy = db.deployments.some(
        d => d.projectId === project.id && (d.status === "queued" || d.status === "building")
      );
      if (busy) continue;

      let sha;
      try {
        sha = await getRemoteSha(project.repoUrl, project.branch || "main");
      } catch {
        continue;
      }
      if (!sha) continue;

      // First observation: record current SHA without redundant rebuild if already deployed
      if (!project.lastCommitSha) {
        const latest = await readDb();
        const p = latest.projects.find(x => x.id === project.id);
        if (p && !p.lastCommitSha) {
          p.lastCommitSha = sha;
          await writeDb(latest);
        }
        continue;
      }

      if (sha !== project.lastCommitSha) {
        const latest = await readDb();
        const p = latest.projects.find(x => x.id === project.id);
        if (!p || p.lastCommitSha === sha) continue;
        p.lastCommitSha = sha;
        const deployment = {
          id: `dpl_${crypto.randomBytes(5).toString("hex")}`,
          projectId: p.id,
          projectSlug: p.slug,
          status: "queued",
          trigger: "auto-poll",
          commitSha: sha.slice(0, 7),
          url: `http://${p.slug}.localhost:${PUBLIC_PORT}`,
          createdAt: new Date().toISOString(),
          finishedAt: null,
          error: null
        };
        latest.deployments.push(deployment);
        await writeDb(latest);
        console.log(`[poller] Detected push on ${p.slug} (${sha.slice(0, 7)}) -> deploying ${deployment.id}`);
        runBuild({ project: p, deployment });
      }
    }
  } finally {
    polling = false;
  }
}

export function startPoller() {
  console.log(`[poller] Auto-deploy git poller started (every ${POLL_INTERVAL_MS / 1000}s)`);
  setTimeout(pollOnce, 5000);
  setInterval(pollOnce, POLL_INTERVAL_MS);
}
