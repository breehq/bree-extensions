import type { Condition, Json, Where } from "./protocol.js";
import { DefinitionError } from "./conditions.js";

export type Duration = `${number}${"d" | "h" | "m" | "s"}` | string;

const UNIT: Record<string, number> = { d: 86_400_000, h: 3_600_000, m: 60_000, s: 1_000 };

/** Parses "2d", "3h", "30m", "45s" or a combination such as "1h30m" into milliseconds. */
export function parseDuration(d: Duration): number {
  if (typeof d !== "string") throw new DefinitionError(`a duration is a string such as "2d", "3h", "30m" or "45s"; got ${JSON.stringify(d)}`);
  const re = /(\d+)([dhms])/g;
  let total = 0;
  let consumed = 0;
  for (const m of d.matchAll(re)) {
    if (m.index !== consumed) break;
    total += Number(m[1]) * UNIT[m[2] as string]!;
    consumed += m[0].length;
  }
  if (consumed !== d.length || consumed === 0) {
    throw new DefinitionError(`invalid duration "${d}": use a number and a unit d, h, m or s, such as "2d", "3h", "30m", "45s" or "1h30m"`);
  }
  if (total <= 0) throw new DefinitionError(`duration "${d}" must be greater than zero`);
  return total;
}

/** Condition helpers that build the protocol's condition objects. */
export const is = {
  in: (...values: Json[]): Condition => ({ in: values.flat() }),
  prefix: (prefix: string): Condition => ({ prefix }),
  exists: (exists = true): Condition => ({ exists }),
  missing: (): Condition => ({ exists: false }),
  contains: (value: Json): Condition => ({ contains: value }),
  not: (condition: Condition): Condition => ({ not: condition }),
};

/** The loop guard: spread into `where` to ignore events this extension caused. */
export const notCausedBySelf: Where = Object.freeze({ "$causation.extension": { not: "$self" } }) as Where;

/** The opposite of the loop guard: only events this extension caused. */
export const causedBySelf: Where = Object.freeze({ "$causation.extension": "$self" }) as Where;

/** Only events a member of the organization caused. */
export const byMember: Where = Object.freeze({ "$causation.principal.member": true }) as Where;
