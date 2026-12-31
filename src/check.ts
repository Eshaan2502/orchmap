import type { Detected } from "./detect.ts";
import type { Sources } from "./mapfile.ts";
import { compare } from "./merge.ts";
import type { OrchMap } from "./types.ts";

export interface CheckReport {
  /** Code and map disagree. */
  errors: string[];
  /** Worth a look; does not fail the check. */
  warnings: string[];
  moved: number;
}

const at = (s?: { file: string; line: number }) => (s ? ` (${s.file}:${s.line})` : "");

export function checkMap(map: OrchMap, found: Detected, src: Sources): CheckReport {
  const errors: string[] = [];
  const warnings: string[] = [];
  let moved = 0;
  const gone = new Set<string>();
  const proof = (who: string, a: { file: string; line: number; text: string } | undefined, id?: string) => {
    if (!a) return;
    const s = src.locate(a);
    if (s.state === "moved") moved++;
    if (s.state !== "gone") return;
    if (id) gone.add(id);
    errors.push(`${who}: ${s.why}.`);
  };
  for (const p of map.parts) proof(`Part "${p.id}"`, p.source, p.id);
  for (const l of map.links) proof(`Link ${l.from} → ${l.to}`, l.source);
  const c = compare(map, found, src);
  for (const p of c.newParts) errors.push(`In the code but not on the map: ${p.kind} "${p.names?.[0] ?? p.id}"${at(p.source)}.`);
  for (const l of c.newLinks) errors.push(`In the code but not on the map: ${l.from} ${l.kind} ${l.to}${at(l.source)}.`);
  for (const p of c.lost) if (!gone.has(p.id)) warnings.push(`Part "${p.id}"${at(p.source)} is on the map, but the scan no longer finds it.`);
  return { errors, warnings, moved };
}
