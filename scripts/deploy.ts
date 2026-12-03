import axios from "axios";
import * as fs from "node:fs";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { config } from "dotenv";

config();

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DIST_DIR = path.resolve(__dirname, "../dist");

function getBranch(): string {
  return process.env.npm_config_branch || process.env.SCREEPS_BRANCH || "default";
}

function getMainModule(): Record<string, string> {
  const mainPath = path.join(DIST_DIR, "main.umd.cjs");
  if (!fs.existsSync(mainPath)) {
    throw new Error(`Build artifact not found: ${mainPath}`);
  }
  return {
    main: fs.readFileSync(mainPath, "utf-8"),
  };
}

async function publishToUrl(url: string): Promise<void> {
  const token = process.env.SCREEPS_TOKEN;
  if (!token) {
    throw new Error("SCREEPS_TOKEN is not set in .env");
  }

  const branch = getBranch();
  const modules = getMainModule();

  const response = await axios.post(
    url,
    { branch, modules },
    {
      headers: {
        "Content-Type": "application/json",
        "X-Token": token,
      },
      timeout: 15_000,
    },
  );
  console.log(`Uploaded branch "${branch}" to ${url}:`, response.data);
}

export async function publishToApi(): Promise<void> {
  await publishToUrl("https://screeps.com/api/user/code");
}

export async function publishToPtr(): Promise<void> {
  await publishToUrl("https://screeps.com/ptr/api/user/code");
}

export async function publishToLocal(): Promise<void> {
  const basePath = process.env.SCREEPS_PATH;
  if (!basePath) {
    throw new Error("SCREEPS_PATH is not set in .env");
  }

  const branch = getBranch();
  const modules = getMainModule();
  const targetPath = path.join(basePath, branch);

  fs.mkdirSync(targetPath, { recursive: true });
  for (const [name, content] of Object.entries(modules)) {
    fs.writeFileSync(path.join(targetPath, `${name}.js`), content, "utf-8");
  }
  console.log(`Copied bundle to local Screeps directory: ${targetPath}`);
}
