import fsp from "node:fs/promises";
import path from "node:path";

const DATA_DIR = path.resolve(process.env.DATA_DIR || "/data");
const DB_PATH = path.join(DATA_DIR, "db.json");

const DEFAULT_DB = {
  projects: [],
  deployments: []
};

async function ensureDataDir() {
  await fsp.mkdir(path.join(DATA_DIR, "deployments"), { recursive: true });
  await fsp.mkdir(path.join(DATA_DIR, "logs"), { recursive: true });
  await fsp.mkdir(path.join(DATA_DIR, "builds"), { recursive: true });
}

export async function readDb() {
  await ensureDataDir();
  try {
    const raw = await fsp.readFile(DB_PATH, "utf8");
    const parsed = JSON.parse(raw);
    return {
      projects: Array.isArray(parsed.projects) ? parsed.projects : [],
      deployments: Array.isArray(parsed.deployments) ? parsed.deployments : []
    };
  } catch {
    return structuredClone(DEFAULT_DB);
  }
}

let writeChain = Promise.resolve();

export function writeDb(db) {
  writeChain = writeChain.then(async () => {
    await ensureDataDir();
    const tmp = `${DB_PATH}.${Date.now()}.tmp`;
    await fsp.writeFile(tmp, JSON.stringify(db, null, 2), "utf8");
    await fsp.rename(tmp, DB_PATH);
  });
  return writeChain;
}

export function getDataDir() {
  return DATA_DIR;
}
