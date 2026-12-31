/** Bringing a fresh scan and an edited map together, without undoing anyone's edits. */

import type { Detected } from "./detect.ts";
import { Sources } from "./mapfile.ts";
import { type Link, linkKey, type OrchMap, type Part } from "./types.ts";

const names = (p: Part) => new Set([p.id, ...(p.names ?? [])]);

/** The map's own part for a detected one: the same source line, or the same name in the same file. */
export function matchPart(map: OrchMap, d: Part, src: Sources, taken: Set<string> = new Set()): Part | null {
  const free = map.parts.filter((p) => !taken.has(p.id) && p.source?.file === d.source!.file);
  const line = (p: Part) => {
    const a = src.locate(p.source!);
    return a.state === "moved" ? a.line : a.state === "ok" ? p.source!.line : -1;
  };
  const shares = (p: Part) => [...names(d)].some((n) => names(p).has(n));
  return free.find((p) => shares(p) && p.kind === d.kind && line(p) === d.source!.line) ?? free.find((p) => shares(p) && p.kind === d.kind) ?? free.find((p) => shares(p)) ?? free.find((p) => p.kind === d.kind && line(p) === d.source!.line) ?? null;
}

const ignored = (map: OrchMap, p: Part) => map.ignore?.some((x) => x === p.id || p.names?.includes(x)) ?? false;
const linkIgnored = (map: OrchMap, from: string, to: string) => map.ignore?.some((x) => x.replace(/\s+/g, "") === `${from}->${to}`) ?? false;

export interface Compared {
  /** detected id → map id */
  ids: Map<string, string>;
  newParts: Part[];
  /** Links between parts on the map that the map lacks, in the map's ids. */
  newLinks: Link[];
  /** Detected parts on the map that the scan no longer finds. */
  lost: Part[];
}

export function compare(map: OrchMap, found: Detected, src: Sources): Compared {
  const ids = new Map<string, string>();
  const taken = new Set<string>();
  const newParts: Part[] = [];
  for (const d of found.parts) {
    if (ignored(map, d)) continue;
    const m = matchPart(map, d, src, taken);
    if (m) {
      ids.set(d.id, m.id);
      taken.add(m.id);
    } else newParts.push(d);
  }
  const have = new Set(map.links.map((l) => `${l.from} ${l.to}`));
  // A part put inside another says the same as a "calls" link to it.
  for (const p of map.parts) if (p.parent) have.add(`${p.parent} ${p.id}`);
  const newLinks: Link[] = [];
  for (const l of found.links) {
    const from = ids.get(l.from);
    const to = ids.get(l.to);
    if (!from || !to || have.has(`${from} ${to}`) || linkIgnored(map, from, to)) continue;
    newLinks.push({ ...l, from, to });
  }
  return { ids, newParts, newLinks, lost: map.parts.filter((p) => p.origin === "detected" && !taken.has(p.id)) };
}

/** Move every anchor to where its text now is; returns how many moved. */
export function refreshAnchors(map: OrchMap, src: Sources): number {
  let moved = 0;
  for (const x of [...map.parts, ...map.links]) {
    if (!x.source) continue;
    const s = src.locate(x.source);
    if (s.state !== "moved") continue;
    x.source = { ...x.source, line: s.line };
    moved++;
  }
  return moved;
}

export function uniqueId(map: OrchMap, want: string): string {
  let id = want;
  for (let n = 2; map.parts.some((p) => p.id === id); n++) id = `${want}-${n}`;
  return id;
}

/** Add what the scan found; labels, summaries, places and ignores already in the map stay as they are. */
export function mergeScan(map: OrchMap, found: Detected, src: Sources): { parts: number; links: number; moved: number; lost: Part[] } {
  const moved = refreshAnchors(map, src);
  const c = compare(map, found, src);
  const added = c.newParts.map((d) => {
    const part = { ...d, id: uniqueId(map, d.id) };
    map.parts.push(part);
    c.ids.set(d.id, part.id);
    return part;
  });
  for (const p of added) {
    if (!p.parent) continue;
    const parent = c.ids.get(p.parent);
    if (parent) p.parent = parent;
    else delete p.parent;
  }
  const have = new Set(map.links.map(linkKey));
  let links = 0;
  for (const l of compare(map, found, src).newLinks) {
    if (have.has(linkKey(l))) continue;
    have.add(linkKey(l));
    map.links.push(l);
    links++;
  }
  return { parts: added.length, links, moved, lost: c.lost };
}
