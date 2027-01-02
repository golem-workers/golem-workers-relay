import { readdir, readFile } from "node:fs/promises";
import path from "node:path";
const root = new URL("../src/", import.meta.url);
for (const name of await readdir(root, { recursive: true })) {
  if (!name.endsWith(".ts") || name.endsWith(".test.ts")) continue;
  const source = await readFile(new URL(name.split(path.sep).join("/"), root), "utf8");
  if (/(?:import|require)\s*\(\s*["']openclaw\/dist\/|(?:\.\.\/|\/dist\/)[\w.-]+-[A-Za-z0-9_-]{8}\.m?js\b/.test(source)) {
    throw new Error(name + ": use named OpenClaw SDK or Gateway contracts, not private build chunks");
  }
}
