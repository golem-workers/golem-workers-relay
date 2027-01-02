import fs from "node:fs";
import JSON5 from "json5";
import { resolveOpenclawConfigPath } from "../common/utils/paths.js";

function field(value: unknown, key: string): unknown {
  if (typeof value !== "object" || value === null || !Object.hasOwn(value, key)) {
    return undefined;
  }
  return (value as Record<string, unknown>)[key];
}

export function transcriptInPostgres(configPath = resolveOpenclawConfigPath()): boolean {
  try {
    const config = JSON5.parse<unknown>(fs.readFileSync(configPath, "utf8"));
    const db = field(config, "database");
    const agent = field(field(db, "families"), "agent");
    return (field(agent, "engine") ?? field(db, "engine")) === "postgres";
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw error;
  }
}
