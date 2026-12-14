import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import { mkdirSync, mkdtempSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { after, test } from "node:test";

const here = path.dirname(fileURLToPath(import.meta.url));
const repo = path.resolve(here, "../../../..");
const cli = path.resolve(here, "../src/cli.js");
const procs: ChildProcess[] = [];

after(() => {
  for (const p of procs) p.kill();
});

// An organization's extensions repository holding two reference extensions.
function layout(): string {
  const root = mkdtempSync(path.join(tmpdir(), "bree-host-"));
  mkdirSync(path.join(root, "extensions"));
  for (const name of ["review-loop", "upkeep"]) symlinkSync(path.join(repo, "reference", name), path.join(root, "extensions", name));
  return root;
}

function host(root: string, env: Record<string, string> = {}): Promise<{ port: number } | { exit: number; output: string }> {
  return new Promise((resolve) => {
    const p = spawn(process.execPath, [cli, "host", "--root", root, "--port", "0"], { env: { ...process.env, ...env } });
    procs.push(p);
    let output = "";
    const read = (chunk: Buffer) => {
      output += chunk.toString();
      for (const line of output.split("\n")) {
        try {
          const m = JSON.parse(line) as { msg?: string; port?: number };
          if (m.msg === "listening" && m.port) resolve({ port: m.port });
        } catch {}
      }
    };
    p.stdout.on("data", read);
    p.stderr.on("data", read);
    p.on("exit", (code) => resolve({ exit: code ?? 1, output }));
  });
}

test("host serves every extension of the repository, or with BREE_EXTENSION only that one", async () => {
  const root = layout();
  const all = await host(root);
  assert.ok("port" in all, JSON.stringify(all));
  assert.deepEqual(await (await fetch(`http://127.0.0.1:${all.port}/`)).json(), { protocol: 2, extensions: ["review-loop", "upkeep"] });

  const one = await host(root, { BREE_EXTENSION: "upkeep" });
  assert.ok("port" in one, JSON.stringify(one));
  assert.deepEqual(await (await fetch(`http://127.0.0.1:${one.port}/`)).json(), { protocol: 2, extensions: ["upkeep"] });

  const missing = await host(root, { BREE_EXTENSION: "nope" });
  assert.ok("exit" in missing && missing.exit !== 0);
  assert.match((missing as { output: string }).output, /no extension nope/);
});

test("an extension must live in a directory named after it", async () => {
  const root = mkdtempSync(path.join(tmpdir(), "bree-host-"));
  mkdirSync(path.join(root, "extensions"));
  symlinkSync(path.join(repo, "reference", "upkeep"), path.join(root, "extensions", "renamed"));
  const r = await host(root);
  assert.ok("exit" in r);
  assert.match((r as { output: string }).output, /extensions\/renamed defines an extension named upkeep/);
});
