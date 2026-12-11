#!/usr/bin/env node
import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { pathToFileURL } from "node:url";
import type { Extension } from "./define.js";
import { host, serve } from "./worker.js";

const USAGE = `usage: bree-extension <command>

  describe <entry>             print the manifest the worker answers to /describe
  serve <entry> [--port N]     serve the worker, signed with BREE_WORKER_SECRET (>= 32 bytes;
                               generated and printed when unset)
  host [--root DIR] [--port N]  serve the extensions under DIR/extensions (default: the current
                               directory) on localhost, as Bree hosts them; with BREE_EXTENSION
                               set, only that one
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

/**
 * The extensions under root/extensions, one per directory named after it,
 * loaded from its package.json `main` (default dist/src/index.js). With
 * `only`, that one alone is loaded: no other extension's code runs in its
 * process.
 */
async function discover(root: string, only: string | undefined): Promise<Extension[]> {
  const dir = path.join(root, "extensions");
  if (!existsSync(dir)) throw new Error(`${dir} doesn't exist`);
  const names = only === undefined ? readdirSync(dir).sort() : [only];
  const found: Extension[] = [];
  for (const name of names) {
    const pkgFile = path.join(dir, name, "package.json");
    if (!existsSync(pkgFile)) {
      if (only !== undefined) throw new Error(`no extension ${only} under ${dir}`);
      continue;
    }
    const pkg = JSON.parse(readFileSync(pkgFile, "utf8")) as { main?: string };
    const ext = await load(path.join(dir, name, pkg.main ?? "dist/src/index.js"));
    if (ext.name !== name) throw new Error(`extensions/${name} defines an extension named ${ext.name}; name the directory after it`);
    found.push(ext);
  }
  if (found.length === 0) throw new Error(`no extensions under ${dir}`);
  return found;
}

function flag(args: string[], name: string): string | undefined {
  const i = args.indexOf(name);
  return i >= 0 ? args[i + 1] : undefined;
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
    case "host": {
      const rawPort = flag(rest, "--port");
      const port = rawPort === undefined ? undefined : Number(rawPort);
      if (port !== undefined && !Number.isInteger(port)) throw new Error("--port takes a number");
      const exts = await discover(path.resolve(flag(rest, "--root") ?? "."), process.env.BREE_EXTENSION || undefined);
      await host(exts, { ...(port !== undefined ? { port } : {}), handleSignals: true });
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
