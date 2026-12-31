/**
 * The part rules cannot do: read the code around the detected parts and
 * propose what joins them. Runs the user's own coding agent, read-only, and
 * keeps nothing whose proof is not found in the source.
 */

import { spawn } from "node:child_process";
import type { Hint } from "./detect.ts";
import type { Sources } from "./mapfile.ts";
import { uniqueId } from "./merge.ts";
import { type Anchor, LINK_KINDS, type Link, linkKey, mapProblems, type OrchMap, PART_KINDS, type Part } from "./types.ts";

// Read-only, and deaf to the repository's own settings, hooks and MCP servers: the code may be a stranger's.
export const DEFAULT_COMMAND = ["claude", "-p", "--output-format", "text", "--setting-sources", "user", "--strict-mcp-config", "--tools", "Read,Grep,Glob", "--allowedTools", "Read,Grep,Glob", "--disallowedTools", "Bash,Edit,Write,NotebookEdit,WebFetch,WebSearch"];

export function agentPrompt(map: OrchMap, hints: Hint[]): string {
  const slim = {
    parts: map.parts.map((p) => ({ id: p.id, kind: p.kind, label: p.label, parent: p.parent, at: p.source && `${p.source.file}:${p.source.line}` })),
    links: map.links.map((l) => `${l.from} ${l.kind} ${l.to}`),
  };
  return `You are completing a map of how this codebase orchestrates its LLM agents. Static rules already found the parts and links below. Read the code (read-only) and propose what they missed.

Look for, in this order:
1. Links the rules could not follow: work queued by a name chosen at run time, rows inserted into a job table directly, status or stage columns that hand work on, callbacks, schedules.
2. Missing parts that matter to someone following a run: a person's approval (human), waiting for other work (wait), outside services (service), the main data stores the flow passes through (store), code stages with no model call (stage).
3. One plain sentence for each important part, saying what it does in this system.

Stay on the agent orchestration. Leave out utilities, UI components and tests. Do not repeat what is already there. Prefer a few certain additions to many weak ones.${map.include ? `\nThe map covers only these files: ${map.include.join(", ")}.` : ""}

Every new part and link needs proof: the file (relative to the repository root), the line number, and the exact text of that one line, copied from the file. Anything whose text is not in the file is thrown away.

Part kinds: ${PART_KINDS.join(", ")}.
Link kinds: ${LINK_KINDS.join(", ")}.

Reply with one JSON object and nothing else:
{"parts":[{"id":"short-kebab-id","kind":"human","label":"Reviewer approves","parent":"optional-id","summary":"…","source":{"file":"src/x.ts","line":12,"text":"exact line"}}],
 "links":[{"from":"id","to":"id","kind":"hands-off","label":"optional, a few words","source":{"file":"src/x.ts","line":12,"text":"exact line"}}],
 "summaries":{"existing-id":"One sentence."},
 "summary":"Two sentences on the whole flow."}

Already on the map:
${JSON.stringify(slim)}

Leads the rules could not settle:
${hints.filter((h) => h.what !== "prompt").map((h) => `- ${h.what}: ${h.text} (${h.source.file}:${h.source.line})`).join("\n") || "- none"}
`;
}

export function runAgent(command: string[], prompt: string, cwd: string, timeoutMs: number): Promise<string> {
  return new Promise((resolve, reject) => {
    const child = spawn(command[0], command.slice(1), { cwd, stdio: ["pipe", "pipe", "pipe"] });
    let out = "";
    let err = "";
    const timer = setTimeout(() => {
      child.kill();
      reject(new Error(`The agent did not finish in ${Math.round(timeoutMs / 1000)} s.`));
    }, timeoutMs);
    child.stdout.on("data", (d) => (out += d));
    child.stderr.on("data", (d) => (err += d));
    child.on("error", (e) => {
      clearTimeout(timer);
      reject((e as NodeJS.ErrnoException).code === "ENOENT" ? new Error(`"${command[0]}" is not installed. Pass your own with --agent-command, or run "orchmap prompt" and paste the answer to "orchmap apply".`) : e);
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      if (code === 0) resolve(out);
      else reject(new Error(`The agent exited with code ${code}: ${(err || out).trim().slice(0, 400)}`));
    });
    child.stdin.on("error", () => {});
    child.stdin.end(prompt);
  });
}

export function parseAnswer(text: string): Record<string, unknown> {
  const start = text.indexOf("{");
  const end = text.lastIndexOf("}");
  if (start < 0 || end < start) throw new Error("The agent's answer holds no JSON object.");
  try {
    return JSON.parse(text.slice(start, end + 1)) as Record<string, unknown>;
  } catch (e) {
    throw new Error(`The agent's answer is not valid JSON: ${(e as Error).message}`);
  }
}

export interface Applied {
  parts: string[];
  links: string[];
  /** What was refused, and why. */
  dropped: string[];
}

/** Add an agent's proposals to the map, each only if its proof checks out. */
export function applyProposal(map: OrchMap, answer: Record<string, unknown>, src: Sources): Applied {
  const out: Applied = { parts: [], links: [], dropped: [] };
  const list = (x: unknown) => (Array.isArray(x) ? (x as Array<Record<string, unknown>>).filter((v) => v && typeof v === "object") : []);
  const text = (x: unknown, max = 300) => (typeof x === "string" && x.trim() ? x.trim().slice(0, max) : undefined);
  const prove = (x: unknown): Anchor | string => {
    const a = x as Anchor | undefined;
    if (!a || typeof a.file !== "string" || typeof a.text !== "string" || !Number.isInteger(a.line)) return "no file, line and text as proof";
    const s = src.locate(a);
    if (s.state === "gone") return s.why;
    const line = s.state === "moved" ? s.line : a.line;
    return { file: a.file, line, text: a.text.trim().slice(0, 160) };
  };
  const renamed = new Map<string, string>();
  const has = (id: string) => map.parts.some((p) => p.id === id);
  const added: Part[] = [];
  for (const p of list(answer.parts)) {
    const id = text(p.id, 80);
    if (!id || !PART_KINDS.includes(p.kind as Part["kind"])) {
      out.dropped.push(`part ${JSON.stringify(p.id)}: no id, or unknown kind ${JSON.stringify(p.kind)}`);
      continue;
    }
    const source = prove(p.source);
    if (typeof source === "string") {
      out.dropped.push(`part "${id}": ${source}`);
      continue;
    }
    const part: Part = { id: uniqueId(map, id), kind: p.kind as Part["kind"], label: text(p.label, 80) ?? id, summary: text(p.summary), source, origin: "proposed" };
    if (typeof p.parent === "string") part.parent = p.parent;
    renamed.set(id, part.id);
    map.parts.push(part);
    added.push(part);
    out.parts.push(part.id);
  }
  for (const p of added) {
    if (!p.parent) continue;
    p.parent = renamed.get(p.parent) ?? p.parent;
    if (mapProblems({ ...map, links: [] }).some((m) => m.includes(`"${p.id}" sits inside`))) delete p.parent;
  }
  const have = new Set(map.links.map(linkKey));
  for (const l of list(answer.links)) {
    const from = renamed.get(String(l.from)) ?? String(l.from);
    const to = renamed.get(String(l.to)) ?? String(l.to);
    const who = `link ${from} → ${to}`;
    if (!has(from) || !has(to) || from === to || !LINK_KINDS.includes(l.kind as Link["kind"])) {
      out.dropped.push(`${who}: an end is not on the map, or unknown kind ${JSON.stringify(l.kind)}`);
      continue;
    }
    const source = prove(l.source);
    if (typeof source === "string") {
      out.dropped.push(`${who}: ${source}`);
      continue;
    }
    const link: Link = { from, to, kind: l.kind as Link["kind"], label: text(l.label, 60), source, origin: "proposed" };
    if (have.has(linkKey(link))) continue;
    have.add(linkKey(link));
    map.links.push(link);
    out.links.push(linkKey(link));
  }
  for (const [id, s] of Object.entries((answer.summaries as Record<string, unknown>) ?? {})) {
    const p = map.parts.find((x) => x.id === id);
    if (p && !p.summary) p.summary = text(s);
  }
  if (!map.summary) map.summary = text(answer.summary, 600);
  return out;
}
