import type { Condition, Envelope, Json, Where } from "./protocol.js";

export class DefinitionError extends Error {
  override name = "DefinitionError";
}

const OPERATORS = ["in", "prefix", "exists", "contains", "not"] as const;
const SEGMENT = /^[A-Za-z0-9_\-]+$/;

export interface ParsedPath {
  envelope: boolean;
  segments: string[];
  many: boolean;
}

export function parsePath(path: string, where = "path"): ParsedPath {
  if (typeof path !== "string" || path.length === 0) throw new DefinitionError(`${where}: a path must be a non-empty string`);
  const envelope = path.startsWith("$");
  const body = envelope ? path.slice(1) : path;
  if (body.length === 0) throw new DefinitionError(`${where}: "${path}" names no field`);
  const segments: string[] = [];
  for (const part of body.split(".")) {
    const m = /^([^\[\]]*)((?:\[\])*)$/.exec(part);
    if (!m || (m[1] === "" && m[2] === "")) {
      throw new DefinitionError(`${where}: "${path}" has an empty or malformed segment ("${part}"); use dots between fields and [] for "any element"`);
    }
    const name = m[1] ?? "";
    if (name !== "") {
      if (!SEGMENT.test(name)) throw new DefinitionError(`${where}: "${path}" has an invalid field name "${name}"`);
      segments.push(name);
    }
    for (let i = 0; i < (m[2] ?? "").length / 2; i++) segments.push("[]");
  }
  if (envelope && segments[0] === "[]") throw new DefinitionError(`${where}: "${path}" must name an envelope field before []`);
  return { envelope, segments, many: segments.includes("[]") };
}

export function resolvePath(event: Envelope, path: ParsedPath): Json[] {
  let current: unknown[] = [path.envelope ? event : event.payload];
  for (const seg of path.segments) {
    const next: unknown[] = [];
    for (const value of current) {
      if (seg === "[]") {
        if (Array.isArray(value)) next.push(...value);
      } else if (Array.isArray(value) && /^\d+$/.test(seg)) {
        const item = value[Number(seg)];
        if (item !== undefined) next.push(item);
      } else if (value !== null && typeof value === "object" && !Array.isArray(value)) {
        const item = (value as Record<string, unknown>)[seg];
        if (item !== undefined) next.push(item);
      }
    }
    current = next;
  }
  return current as Json[];
}

function isScalar(v: unknown): v is string | number | boolean | null {
  return v === null || typeof v === "string" || typeof v === "number" || typeof v === "boolean";
}

function jsonEqual(a: unknown, b: unknown): boolean {
  if (isScalar(a) || isScalar(b)) return a === b;
  return JSON.stringify(a) === JSON.stringify(b);
}

export function validateCondition(cond: unknown, where: string): asserts cond is Condition {
  if (isScalar(cond)) return;
  if (typeof cond !== "object" || Array.isArray(cond)) {
    throw new DefinitionError(`${where}: a condition is a scalar or one of {in}, {prefix}, {exists}, {contains}, {not}; got ${JSON.stringify(cond)}`);
  }
  const keys = Object.keys(cond as object);
  const [op] = keys;
  if (keys.length !== 1 || !(OPERATORS as readonly string[]).includes(op ?? "")) {
    throw new DefinitionError(
      `${where}: a condition object must have exactly one of ${OPERATORS.join(", ")}; got ${JSON.stringify(cond)}. ` +
        `To match several fields, put each path in "where" separately`,
    );
  }
  const value = (cond as Record<string, unknown>)[op as string];
  switch (op) {
    case "in":
      if (!Array.isArray(value) || value.length === 0) throw new DefinitionError(`${where}: {in} takes a non-empty array`);
      for (const v of value) if (!isScalar(v)) throw new DefinitionError(`${where}: {in} takes scalars; got ${JSON.stringify(v)}`);
      return;
    case "prefix":
      if (typeof value !== "string" || value === "") throw new DefinitionError(`${where}: {prefix} takes a non-empty string`);
      return;
    case "exists":
      if (typeof value !== "boolean") throw new DefinitionError(`${where}: {exists} takes true or false`);
      return;
    case "contains":
      if (value === undefined) throw new DefinitionError(`${where}: {contains} needs a value`);
      return;
    case "not":
      validateCondition(value, `${where}.not`);
      return;
  }
}

export function validateWhere(where: unknown, at: string): asserts where is Where {
  if (where === undefined) return;
  if (where === null || typeof where !== "object" || Array.isArray(where)) {
    throw new DefinitionError(`${at}: "where" must be an object of path → condition`);
  }
  for (const [path, cond] of Object.entries(where)) {
    parsePath(path, `${at}["${path}"]`);
    if (cond === undefined) throw new DefinitionError(`${at}["${path}"]: the condition is undefined`);
    validateCondition(cond, `${at}["${path}"]`);
  }
}

function self(v: unknown, name: string): unknown {
  return v === "$self" ? name : v;
}

export function evaluate(cond: Condition, values: Json[], many: boolean, extension: string): boolean {
  if (isScalar(cond)) return values.some((v) => jsonEqual(v, self(cond, extension)));
  if ("not" in cond) return !evaluate(cond.not, values, many, extension);
  if ("in" in cond) return values.some((v) => cond.in.some((c) => jsonEqual(v, self(c, extension))));
  if ("prefix" in cond) return values.some((v) => typeof v === "string" && v.startsWith(cond.prefix));
  if ("exists" in cond) return values.some((v) => v !== null) === cond.exists;
  if ("contains" in cond) {
    const target = self(cond.contains, extension);
    if (many) return values.some((v) => jsonEqual(v, target));
    return values.some((v) => Array.isArray(v) && v.some((e) => jsonEqual(e, target)));
  }
  return false;
}

export function matchesWhere(event: Envelope, where: Where | undefined, extension: string): boolean {
  if (!where) return true;
  for (const [path, cond] of Object.entries(where)) {
    const parsed = parsePath(path);
    if (!evaluate(cond, resolvePath(event, parsed), parsed.many, extension)) return false;
  }
  return true;
}

export function explainWhere(event: Envelope, where: Where | undefined, extension: string): string[] {
  const failed: string[] = [];
  for (const [path, cond] of Object.entries(where ?? {})) {
    const parsed = parsePath(path);
    const values = resolvePath(event, parsed);
    if (!evaluate(cond, values, parsed.many, extension)) {
      failed.push(`${path} ${JSON.stringify(cond)} (found ${values.length === 0 ? "nothing" : JSON.stringify(parsed.many ? values : values[0])})`);
    }
  }
  return failed;
}

interface KeyPart {
  literal?: string;
  path?: ParsedPath;
}

export function parseKeyTemplate(template: string, at: string): KeyPart[] {
  if (typeof template !== "string" || template.length === 0) throw new DefinitionError(`${at}: a key template must be a non-empty string`);
  const parts: KeyPart[] = [];
  let rest = template;
  while (rest.length > 0) {
    const open = rest.indexOf("{");
    const close = rest.indexOf("}");
    if (open === -1) {
      if (close !== -1) throw new DefinitionError(`${at}: "${template}" has an unmatched "}"`);
      parts.push({ literal: rest });
      break;
    }
    if (close !== -1 && close < open) throw new DefinitionError(`${at}: "${template}" has an unmatched "}"`);
    if (open > 0) parts.push({ literal: rest.slice(0, open) });
    const end = rest.indexOf("}", open);
    if (end === -1) throw new DefinitionError(`${at}: "${template}" has an unmatched "{"`);
    const inner = rest.slice(open + 1, end);
    if (inner.includes("{")) throw new DefinitionError(`${at}: "${template}" nests braces`);
    parts.push({ path: parsePath(inner, `${at} {${inner}}`) });
    rest = rest.slice(end + 1);
  }
  return parts;
}

export function renderKeys(template: string, event: Envelope): string[] {
  let keys = [""];
  for (const part of parseKeyTemplate(template, "key")) {
    if (part.literal !== undefined) {
      keys = keys.map((k) => k + part.literal);
      continue;
    }
    const values = resolvePath(event, part.path!).filter(
      (v): v is string | number | boolean => typeof v === "string" || typeof v === "number" || typeof v === "boolean",
    );
    if (values.length === 0) return [];
    const unique = [...new Set(values.map(String))];
    keys = keys.flatMap((k) => unique.map((v) => k + v));
  }
  return [...new Set(keys)];
}
