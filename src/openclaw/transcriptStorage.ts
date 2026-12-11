import fs from "node:fs";
import JSON5 from "json5";
import { resolveOpenclawConfigPath } from "../common/utils/paths.js";

export function transcriptInPostgres(configPath = resolveOpenclawConfigPath()): boolean {
  try {
    const db = JSON5.parse(fs.readFileSync(configPath, "utf8"))?.database;
    return (db?.families?.agent?.engine ?? db?.engine) === "postgres";
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw error;
  }
}
