import { DefinitionError } from "./conditions.js";

const TYPES = ["object", "array", "string", "number", "integer", "boolean", "null"];

type Schema = Record<string, unknown>;

/** Checks the parts of a JSON schema the SDK validates: type, properties, required, items, enum. */
export function validateSchema(schema: unknown, at: string): void {
  if (!schema || typeof schema !== "object" || Array.isArray(schema)) throw new DefinitionError(`${at}: a schema is an object`);
  const s = schema as Schema;
  if (s.type !== undefined) {
    const types = Array.isArray(s.type) ? s.type : [s.type];
    for (const t of types) if (!TYPES.includes(t as string)) throw new DefinitionError(`${at}.type: unknown type ${JSON.stringify(t)}`);
  }
  if (s.properties !== undefined) {
    if (!s.properties || typeof s.properties !== "object" || Array.isArray(s.properties)) throw new DefinitionError(`${at}.properties: an object`);
    for (const [k, v] of Object.entries(s.properties)) validateSchema(v, `${at}.properties.${k}`);
  }
  if (s.required !== undefined && (!Array.isArray(s.required) || s.required.some((r) => typeof r !== "string"))) {
    throw new DefinitionError(`${at}.required: an array of property names`);
  }
  if (s.items !== undefined) validateSchema(s.items, `${at}.items`);
  if (s.enum !== undefined && (!Array.isArray(s.enum) || s.enum.length === 0)) throw new DefinitionError(`${at}.enum: a non-empty array`);
  if (s.additionalProperties !== undefined && typeof s.additionalProperties !== "boolean") validateSchema(s.additionalProperties, `${at}.additionalProperties`);
}

function typeOf(v: unknown): string {
  if (v === null) return "null";
  if (Array.isArray(v)) return "array";
  if (typeof v === "number") return Number.isInteger(v) ? "integer" : "number";
  return typeof v;
}

/** Validates a value against the supported subset; returns the problems found. */
export function checkValue(schema: unknown, value: unknown, at = "arguments"): string[] {
  const s = schema as Schema;
  const errors: string[] = [];
  if (s.type !== undefined) {
    const types = (Array.isArray(s.type) ? s.type : [s.type]) as string[];
    const actual = typeOf(value);
    const ok = types.some((t) => t === actual || (t === "number" && actual === "integer"));
    if (!ok) return [`${at}: expected ${types.join(" or ")}, got ${actual}`];
  }
  if (s.enum && !(s.enum as unknown[]).some((e) => JSON.stringify(e) === JSON.stringify(value))) {
    errors.push(`${at}: must be one of ${JSON.stringify(s.enum)}`);
  }
  if (s.const !== undefined && JSON.stringify(s.const) !== JSON.stringify(value)) errors.push(`${at}: must be ${JSON.stringify(s.const)}`);
  if (typeof value === "string") {
    if (typeof s.minLength === "number" && value.length < s.minLength) errors.push(`${at}: shorter than ${s.minLength}`);
    if (typeof s.maxLength === "number" && value.length > s.maxLength) errors.push(`${at}: longer than ${s.maxLength}`);
  }
  if (typeof value === "number") {
    if (typeof s.minimum === "number" && value < s.minimum) errors.push(`${at}: less than ${s.minimum}`);
    if (typeof s.maximum === "number" && value > s.maximum) errors.push(`${at}: greater than ${s.maximum}`);
  }
  if (Array.isArray(value)) {
    if (typeof s.minItems === "number" && value.length < s.minItems) errors.push(`${at}: fewer than ${s.minItems} items`);
    if (typeof s.maxItems === "number" && value.length > s.maxItems) errors.push(`${at}: more than ${s.maxItems} items`);
    if (s.items) value.forEach((v, i) => errors.push(...checkValue(s.items, v, `${at}[${i}]`)));
  }
  if (value && typeof value === "object" && !Array.isArray(value)) {
    const obj = value as Record<string, unknown>;
    for (const r of (s.required as string[] | undefined) ?? []) if (obj[r] === undefined) errors.push(`${at}.${r}: required`);
    const props = (s.properties as Record<string, unknown> | undefined) ?? {};
    for (const [k, v] of Object.entries(obj)) {
      if (k in props) errors.push(...checkValue(props[k], v, `${at}.${k}`));
      else if (s.additionalProperties === false) errors.push(`${at}.${k}: not allowed`);
      else if (s.additionalProperties && typeof s.additionalProperties === "object") errors.push(...checkValue(s.additionalProperties, v, `${at}.${k}`));
    }
  }
  return errors;
}
