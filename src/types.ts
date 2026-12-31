/** The map file: parts, links between them, and proof (a file and line) for each. */

export const PART_KINDS = ["group", "agent", "model", "tool", "stage", "job", "wait", "human", "store", "service"] as const;
export type PartKind = (typeof PART_KINDS)[number];

export const LINK_KINDS = ["calls", "hands-off", "waits-on", "reads", "writes"] as const;
export type LinkKind = (typeof LINK_KINDS)[number];

/** detected: a rule found it. proposed: a coding agent suggested it. confirmed: a person wrote or accepted it. */
export const ORIGINS = ["detected", "proposed", "confirmed"] as const;
export type Origin = (typeof ORIGINS)[number];

/** Where the proof is. `text` is the trimmed source line, so the proof survives lines moving. */
export interface Anchor {
  file: string;
  line: number;
  text: string;
}

export interface Part {
  id: string;
  kind: PartKind;
  label: string;
  /** The part this one sits inside. */
  parent?: string;
  summary?: string;
  source?: Anchor;
  /** Other names runtime events use for this part (a tool name, a job type, an agent name). */
  names?: string[];
  origin: Origin;
}

export interface Link {
  from: string;
  to: string;
  kind: LinkKind;
  label?: string;
  source?: Anchor;
  origin: Origin;
}

export interface OrchMap {
  version: 1;
  name: string;
  summary?: string;
  /** Which files the map covers. Globs, relative to the map file. Everything when absent. */
  include?: string[];
  exclude?: string[];
  /** Your own wrappers, when the detectors cannot see through them. */
  detect?: {
    /** Calls that reach a model, e.g. "llm.ask" or "askModel". */
    modelCalls?: string[];
    /** Calls whose first argument names a queued job, e.g. "pushJob". */
    enqueueCalls?: string[];
  };
  /** Ids or names of detected parts left off the map on purpose. */
  ignore?: string[];
  parts: Part[];
  links: Link[];
}

export const linkKey = (l: Pick<Link, "from" | "to" | "kind">) => `${l.from} ${l.kind} ${l.to}`;

/** Every problem with a map's shape, in words. Empty when it is sound. */
export function mapProblems(x: unknown): string[] {
  const out: string[] = [];
  const m = x as OrchMap;
  if (!m || typeof m !== "object") return ["The map is not a JSON object."];
  if (m.version !== 1) out.push(`version must be 1, not ${JSON.stringify(m.version)}.`);
  if (typeof m.name !== "string" || !m.name) out.push("name is missing.");
  if (!Array.isArray(m.parts) || !Array.isArray(m.links)) return [...out, "parts and links must both be lists."];
  const byId = new Map<string, Part>();
  for (const p of m.parts) {
    if (!p || typeof p.id !== "string" || !p.id) {
      out.push("A part has no id.");
      continue;
    }
    if (byId.has(p.id)) out.push(`Two parts share the id "${p.id}".`);
    byId.set(p.id, p);
    if (!PART_KINDS.includes(p.kind)) out.push(`Part "${p.id}" has unknown kind ${JSON.stringify(p.kind)}.`);
    if (typeof p.label !== "string") out.push(`Part "${p.id}" has no label.`);
    if (!ORIGINS.includes(p.origin)) out.push(`Part "${p.id}" has unknown origin ${JSON.stringify(p.origin)}.`);
    if (p.source) out.push(...anchorProblems(p.source, `Part "${p.id}"`));
  }
  for (const p of byId.values()) {
    if (p.parent === undefined) continue;
    if (!byId.has(p.parent)) out.push(`Part "${p.id}" sits inside "${p.parent}", which does not exist.`);
    const seen = new Set([p.id]);
    for (let q = byId.get(p.parent); q; q = q.parent ? byId.get(q.parent) : undefined) {
      if (seen.has(q.id)) {
        out.push(`Part "${p.id}" sits inside itself.`);
        break;
      }
      seen.add(q.id);
    }
  }
  for (const l of m.links) {
    const name = `Link ${l?.from} → ${l?.to}`;
    if (!byId.has(l?.from)) out.push(`${name}: "${l?.from}" does not exist.`);
    if (!byId.has(l?.to)) out.push(`${name}: "${l?.to}" does not exist.`);
    if (!LINK_KINDS.includes(l?.kind)) out.push(`${name} has unknown kind ${JSON.stringify(l?.kind)}.`);
    if (!ORIGINS.includes(l?.origin)) out.push(`${name} has unknown origin ${JSON.stringify(l?.origin)}.`);
    if (l?.source) out.push(...anchorProblems(l.source, name));
  }
  return out;
}

function anchorProblems(a: Anchor, who: string): string[] {
  const ok = typeof a.file === "string" && Number.isInteger(a.line) && a.line > 0 && typeof a.text === "string";
  return ok ? [] : [`${who} has a source without a file, line and text.`];
}
