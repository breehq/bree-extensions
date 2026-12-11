#!/usr/bin/env node
import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { pathToFileURL } from "node:url";
import type { Extension } from "./define.js";
import { serve } from "./worker.js";

const USAGE = `usage: bree-extension <command>

  describe <entry>             print the manifest the worker answers to /describe
  serve <entry> [--port N]     serve the worker, signed with BREE_WORKER_SECRET (>= 32 bytes;
                               generated and printed when unset)
  test [patterns...]           build with tsc when there's a tsconfig.json, then run node --test
                               (default pattern: dist/**/*.test.js)

<entry> is a module whose default export is extension({...}), e.g. dist/src/index.js.`;

async function load(entry: string | undefined): Promise<Extension> {
  if (!entry) throw new Error(`an entry module is required\n\n${USAGE}`);
  const file = path.resolve(entry);
  if (!existsSync(file)) throw new Error(`${entry} doesn't exist; build first (npm run build)`);
  const mod = (await import(pathToFileURL(file).href)) as { default?: unknown };
  const ext = mod.default as Extension | undefined;
  if (!ext || typeof ext.describe !== "function") throw new Error(`${entry}: its default export must be extension({...})`);
  return ext;
}

function test(patterns: string[]): number {
  const cwd = process.cwd();
  if (existsSync(path.join(cwd, "tsconfig.json"))) {
    let tsc: string;
    try {
      tsc = createRequire(path.join(cwd, "package.json")).resolve("typescript/bin/tsc");
    } catch {
      console.error("bree-extension test: typescript isn't installed here; run npm install");
      return 1;
    }
    const build = spawnSync(process.execPath, [tsc, "-p", "."], { stdio: "inherit", cwd });
    if (build.status !== 0) return build.status ?? 1;
  }
  const run = spawnSync(process.execPath, ["--test", ...(patterns.length ? patterns : ["dist/**/*.test.js"])], { stdio: "inherit", cwd });
  return run.status ?? 1;
}

async function main(argv: string[]): Promise<number> {
  const [command, ...rest] = argv;
  switch (command) {
    case "describe": {
      const ext = await load(rest[0]);
      process.stdout.write(JSON.stringify(ext.describe(), null, 2) + "\n");
      return 0;
    }
    case "serve": {
      const ext = await load(rest[0]);
      const i = rest.indexOf("--port");
      const port = i >= 0 ? Number(rest[i + 1]) : undefined;
      if (port !== undefined && !Number.isInteger(port)) throw new Error("--port takes a number");
      let secret = process.env.BREE_WORKER_SECRET;
      if (!secret) {
        secret = randomBytes(32).toString("hex");
        process.stderr.write(`No BREE_WORKER_SECRET set; generated one. Register this worker's URL with it:\nBREE_WORKER_SECRET=${secret}\n`);
      }
      await serve(ext, { ...(port !== undefined ? { port } : {}), secret, handleSignals: true });
      return -1;
    }
    case "test":
      return test(rest);
    case undefined:
    case "help":
    case "--help":
    case "-h":
      console.log(USAGE);
      return command === undefined ? 1 : 0;
    default:
      console.error(`unknown command "${command}"\n\n${USAGE}`);
      return 1;
  }
}

main(process.argv.slice(2)).then(
  (code) => {
    if (code >= 0) process.exitCode = code;
  },
  (e: unknown) => {
    console.error(`bree-extension: ${e instanceof Error ? e.message : String(e)}`);
    process.exitCode = 1;
  },
);
