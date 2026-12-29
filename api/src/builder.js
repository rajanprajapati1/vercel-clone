import { spawn } from "node:child_process";
import fsp from "node:fs/promises";
import path from "node:path";
import { EventEmitter } from "node:events";
import { getDataDir, readDb, writeDb } from "./db.js";

const BUILD_IMAGE = process.env.BUILD_IMAGE || "node:22-alpine";
const HOST_DATA_DIR = process.env.HOST_DATA_DIR || getDataDir();
const PUBLIC_PORT = Number(process.env.PUBLIC_PORT || 8000);

export const logBus = new EventEmitter();
logBus.setMaxListeners(100);

function emitLog(deploymentId, line) {
  const text = `${line}\n`;
  logBus.emit(deploymentId, text);
  return text;
}

function runCommand(cmd, args, { cwd, onLine } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(cmd, args, { cwd, stdio: ["ignore", "pipe", "pipe"] });
    const handleChunk = chunk => {
      for (const line of chunk.toString("utf8").split(/\r?\n/)) {
        if (line) onLine?.(line);
      }
    };
    child.stdout.on("data", handleChunk);
    child.stderr.on("data", handleChunk);
    child.on("error", reject);
    child.on("close", code => {
      if (code === 0) resolve();
      else reject(new Error(`${cmd} exited with code ${code}`));
    });
  });
}

async function copyDir(src, dest) {
  await fsp.mkdir(dest, { recursive: true });
  await fsp.cp(src, dest, {
    recursive: true,
    filter: p => !p.includes(`${path.sep}.git`) && !p.includes(`${path.sep}node_modules`)
  });
}

export async function activateDeployment(slug, deploymentId) {
  const dataDir = getDataDir();
  const projectDeployDir = path.join(dataDir, "deployments", slug);
  const targetDir = path.join(projectDeployDir, deploymentId);
  const stat = await fsp.stat(targetDir).catch(() => null);
  if (!stat || !stat.isDirectory()) {
    throw new Error(`Deployment output missing: ${deploymentId}`);
  }
  const currentLink = path.join(projectDeployDir, "current");
  const tempLink = path.join(projectDeployDir, `.current-${Date.now()}`);
  await fsp.symlink(targetDir, tempLink, "dir");
  await fsp.rename(tempLink, currentLink);
}

export async function runBuild({ project, deployment }) {
  const dataDir = getDataDir();
  const logFile = path.join(dataDir, "logs", `${deployment.id}.log`);
  const buildDir = path.join(dataDir, "builds", deployment.id);
  const hostBuildDir = path.join(HOST_DATA_DIR, "builds", deployment.id);
  const outDir = path.join(dataDir, "deployments", project.slug, deployment.id);

  await fsp.mkdir(path.dirname(logFile), { recursive: true });
  await fsp.mkdir(buildDir, { recursive: true });
  await fsp.mkdir(path.dirname(outDir), { recursive: true });

  const logHandle = await fsp.open(logFile, "w");
  const log = async msg => {
    const line = `[${new Date().toISOString().slice(11, 19)}] ${msg}`;
    const text = emitLog(deployment.id, line);
    await logHandle.write(text).catch(() => {});
  };

  const updateStatus = async (status, extra = {}) => {
    const db = await readDb();
    const dep = db.deployments.find(d => d.id === deployment.id);
    if (dep) {
      dep.status = status;
      Object.assign(dep, extra);
      if (status === "ready" || status === "failed") {
        dep.finishedAt = new Date().toISOString();
      }
      await writeDb(db);
    }
  };

  try {
    await updateStatus("building");
    await log(`Starting deployment ${deployment.id} for ${project.name} (${project.slug})`);
    await log(`Cloning ${project.repoUrl} (branch: ${project.branch})...`);

    await runCommand(
      "git",
      ["clone", "--depth", "1", "--branch", project.branch, project.repoUrl, buildDir],
      { onLine: l => { log(l); } }
    );

    const hasPkg = await fsp.stat(path.join(buildDir, "package.json")).then(s => s.isFile()).catch(() => false);
    const outputSubdir = (project.outputDir || "").trim() || (hasPkg ? "dist" : ".");

    if (hasPkg) {
      const installCmd = (project.installCommand || "npm install").trim();
      const buildCmd = (project.buildCommand || "npm run build").trim();
      await log(`Detected package.json — running build in Docker (${BUILD_IMAGE})`);
      await log(`Install: ${installCmd}`);
      await log(`Build:   ${buildCmd}`);

      const dockerArgs = [
        "run", "--rm",
        "--memory=1536m",
        "-v", `${hostBuildDir}:/workspace`,
        "-w", "/workspace"
      ];

      for (const [k, v] of Object.entries(project.env || {})) {
        if (/^[A-Za-z_][A-Za-z0-9_]*$/.test(k)) {
          dockerArgs.push("-e", `${k}=${String(v)}`);
        }
      }

      dockerArgs.push(
        BUILD_IMAGE,
        "sh", "-lc",
        `${installCmd} && ${buildCmd}`
      );

      await runCommand("docker", dockerArgs, { onLine: l => { log(l); } });
    } else {
      await log("No package.json found — treating repository as static site.");
    }

    const builtPath = path.resolve(buildDir, outputSubdir);
    const builtStat = await fsp.stat(builtPath).catch(() => null);
    if (!builtStat || !builtStat.isDirectory()) {
      throw new Error(`Output directory "${outputSubdir}" not found after build.`);
    }

    await log(`Publishing output "${outputSubdir}" -> ${outDir}`);
    await copyDir(builtPath, outDir);
    await activateDeployment(project.slug, deployment.id);

    const db = await readDb();
    const proj = db.projects.find(p => p.id === project.id);
    if (proj) {
      proj.activeDeploymentId = deployment.id;
      proj.updatedAt = new Date().toISOString();
      await writeDb(db);
    }

    const url = `http://${project.slug}.localhost:${PUBLIC_PORT}`;
    await updateStatus("ready", { url });
    await log(`Deployment READY at ${url}`);
    logBus.emit(deployment.id, "__END__:ready");
  } catch (err) {
    await log(`BUILD FAILED: ${err.message}`);
    await updateStatus("failed", { error: err.message });
    logBus.emit(deployment.id, "__END__:failed");
  } finally {
    await logHandle.close().catch(() => {});
    await fsp.rm(buildDir, { recursive: true, force: true }).catch(() => {});
  }
}

export async function readLogFile(deploymentId) {
  const logFile = path.join(getDataDir(), "logs", `${deploymentId}.log`);
  return fsp.readFile(logFile, "utf8").catch(() => "");
}
