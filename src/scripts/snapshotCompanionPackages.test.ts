import { execFileSync } from "node:child_process";
import { lstatSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";

it("bakes self-contained companion packages that still import after package-only relocation", () => {
  const prepare = readFileSync("scripts/prepare-agent-server.sh", "utf8");
  const script = prepare.split("<<'NPM_COMPANIONS'\n")[1].split("\nNPM_COMPANIONS\n")[0];
  const dir = mkdtempSync(join(tmpdir(), "snapshot-companions-"));
  const root = join(dir, "global"), pkg = join(root, "openclaw");
  try {
    mkdirSync(pkg, {recursive:true});
    const names = ["grammy", "playwright", "@grammyjs/runner", "@grammyjs/transformer-throttler", "@buape/carbon", "@larksuiteoapi/node-sdk", "@slack/bolt"];
    for (const name of names) {
      const source = join(root, name); mkdirSync(source, {recursive:true});
      writeFileSync(join(source, "package.json"), '{"exports":{"import":"./entry.mjs"}}');
      writeFileSync(join(source, "module.mjs"), "export default 1;");
      symlinkSync("module.mjs", join(source, "entry.mjs"));
    }
    execFileSync(process.execPath, ["--input-type=module", "-e", script, "companions", root]);
    const retained = join(dir, "retained");
    renameSync(pkg, retained); rmSync(root, {recursive:true});
    for (const name of names) expect(lstatSync(join(retained, "node_modules", name)).isDirectory()).toBe(true);
    execFileSync(process.execPath, ["--input-type=module", "-e", "for(const name of process.argv.slice(1)) await import(name)", ...names], {cwd:retained});
  } finally { rmSync(dir, {recursive:true, force:true}); }
});
