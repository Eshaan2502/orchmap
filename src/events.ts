/** What a running system says, and which part of the map it is about. */

import type { OrchMap, Part } from "./types.ts";

export const STATES = ["running", "waiting", "done", "failed", "note"] as const;
export type State = (typeof STATES)[number];

export interface RunEvent {
  run: string;
  /** A part's id, or any of its names. */
  part: string;
  state: State;
  /** Milliseconds since 1970. Now, when absent. */
  at?: number;
  /** Ties a start to its end when the same part runs several times at once. */
  id?: string;
  /** The part this happens inside, to tell apart two tools with one name. */
  within?: string;
  label?: string;
  error?: string;
  costUsd?: number;
  tokensIn?: number;
  tokensOut?: number;
  /** Anything worth reading later: a prompt, arguments, an answer. */
  data?: unknown;
}

export interface PlacedEvent extends RunEvent {
  seq: number;
  at: number;
  /** The part's id on the map; null when nothing on the map matches. */
  on: string | null;
  /** Why it was not placed. */
  why?: string;
}

const MAX_TEXT = 20_000;

export function readEvent(x: unknown): RunEvent | string {
  const e = x as RunEvent;
  if (!e || typeof e !== "object") return "not an object";
  if (typeof e.run !== "string" || !e.run) return "run is missing";
  if (typeof e.part !== "string" || !e.part) return "part is missing";
  if (!STATES.includes(e.state)) return `state must be one of ${STATES.join(", ")}`;
  const str = (v: unknown) => (typeof v === "string" ? v.slice(0, MAX_TEXT) : undefined);
  const num = (v: unknown) => (typeof v === "number" && Number.isFinite(v) ? v : undefined);
  let data = e.data;
  if (data !== undefined) {
    const s = JSON.stringify(data) ?? "";
    if (s.length > MAX_TEXT) data = `${s.slice(0, MAX_TEXT)}… (cut at ${MAX_TEXT} characters)`;
  }
  const out: RunEvent = { run: e.run.slice(0, 200), part: e.part.slice(0, 200), state: e.state, at: num(e.at), id: str(e.id), within: str(e.within), label: str(e.label), error: str(e.error), costUsd: num(e.costUsd), tokensIn: num(e.tokensIn), tokensOut: num(e.tokensOut), data };
  for (const k of Object.keys(out) as Array<keyof RunEvent>) if (out[k] === undefined) delete out[k];
  return out;
}

/** Finds the part a name means. Two parts can share a name; the part it runs inside decides. */
export class Places {
  private byId: Map<string, Part>;
  private byName = new Map<string, Part[]>();
  constructor(map: OrchMap) {
    this.byId = new Map(map.parts.map((p) => [p.id, p]));
    for (const p of map.parts) for (const n of new Set(p.names ?? [])) this.byName.set(n, [...(this.byName.get(n) ?? []), p]);
  }

  find(name: string, within?: string): { on: string | null; why?: string } {
    const named = this.byName.get(name) ?? [];
    if (within) {
      const outer = this.find(within).on;
      const inner = named.filter((p) => outer && this.inside(p, outer));
      if (inner.length === 1) return { on: inner[0].id };
    }
    if (this.byId.has(name)) return { on: name };
    if (named.length === 1) return { on: named[0].id };
    return { on: null, why: named.length ? `"${name}" could be ${named.map((p) => p.id).join(" or ")}; send the id, or "within"` : `nothing on the map is called "${name}"` };
  }

  private inside(p: Part, outer: string): boolean {
    for (let q: Part | undefined = p; q; q = q.parent ? this.byId.get(q.parent) : undefined) if (q.id === outer) return true;
    return false;
  }
}

/** The runs a server remembers, oldest dropped first. */
export class RunLog {
  readonly runs = new Map<string, PlacedEvent[]>();
  private places: Places;
  private seq = 0;
  private maxRuns: number;
  private maxEvents: number;
  constructor(map: OrchMap, maxRuns = 50, maxEvents = 20_000) {
    this.places = new Places(map);
    this.maxRuns = maxRuns;
    this.maxEvents = maxEvents;
  }

  /** The map changed on disk: place everything again. */
  setMap(map: OrchMap) {
    this.places = new Places(map);
    for (const evs of this.runs.values()) for (const e of evs) this.place(e);
  }

  add(e: RunEvent): PlacedEvent {
    const p: PlacedEvent = { ...e, seq: ++this.seq, at: e.at ?? Date.now(), on: null };
    this.place(p);
    if (!this.runs.has(e.run)) {
      this.runs.set(e.run, []);
      if (this.runs.size > this.maxRuns) this.runs.delete(this.runs.keys().next().value!);
    }
    const evs = this.runs.get(e.run)!;
    evs.push(p);
    if (evs.length > this.maxEvents) evs.splice(0, evs.length - this.maxEvents);
    return p;
  }

  private place(e: PlacedEvent) {
    const r = this.places.find(e.part, e.within);
    e.on = r.on;
    if (r.why) e.why = r.why;
    else delete e.why;
  }
}
