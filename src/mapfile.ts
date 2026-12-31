import fs from "node:fs";
import path from "node:path";
import { type Anchor, type OrchMap, mapProblems } from "./types.ts";

export const MAP_FILE = "orchmap.json";

export function loadMap(file: string): OrchMap {
  let raw: unknown;
  try {
    raw = JSON.parse(fs.readFileSync(file, "utf8"));
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") throw new Error(`No map at ${file}. Run "orchmap scan" first.`);
    throw new Error(`${file} is not valid JSON: ${(err as Error).message}`);
  }
  const problems = mapProblems(raw);
  if (problems.length) throw new Error(`${file} is not a valid map:\n${problems.map((p) => `  - ${p}`).join("\n")}`);
  return raw as OrchMap;
}

/** One part or link per line, so a pull request shows exactly what changed. */
export function formatMap(m: OrchMap): string {
  const { parts, links, ...head } = m;
  const top = JSON.stringify({ $schema: "https://unpkg.com/orchmap/schema.json", ...head }, null, 2).replace(/\n}$/, "");
  const rows = (xs: unknown[]) => (xs.length ? `[\n${xs.map((x) => `    ${JSON.stringify(x)}`).join(",\n")}\n  ]` : "[]");
  return `${top},\n  "parts": ${rows(parts)},\n  "links": ${rows(links)}\n}\n`;
}

export function saveMap(file: string, m: OrchMap) {
  const problems = mapProblems(m);
  if (problems.length) throw new Error(`Refusing to write an invalid map:\n${problems.join("\n")}`);
  fs.writeFileSync(file, formatMap(m));
}

export const lineText = (s: string) => s.trim().slice(0, 160);

export type AnchorState = { state: "ok" } | { state: "moved"; line: number } | { state: "gone"; why: string };

/** Reads source files once, and refuses paths outside the root. */
export class Sources {
  private cache = new Map<string, string[] | null>();
  readonly root: string;
  constructor(root: string) {
    this.root = fs.realpathSync(root);
  }

  lines(file: string): string[] | null {
    if (!this.cache.has(file)) this.cache.set(file, this.read(file));
    return this.cache.get(file)!;
  }

  private read(file: string): string[] | null {
    try {
      const full = fs.realpathSync(path.resolve(this.root, file));
      const rel = path.relative(this.root, full);
      if (rel.startsWith("..") || path.isAbsolute(rel)) return null;
      return fs.readFileSync(full, "utf8").split(/\r?\n/);
    } catch {
      return null;
    }
  }

  /** Is the proof still where the map says, elsewhere in the file, or gone? */
  locate(a: Anchor): AnchorState {
    const lines = this.lines(a.file);
    if (!lines) return { state: "gone", why: `${a.file} no longer exists` };
    const want = lineText(a.text);
    if (!want) return { state: "gone", why: "the proof has no text to look for" };
    if (lineText(lines[a.line - 1] ?? "") === want) return { state: "ok" };
    let best = -1;
    lines.forEach((l, i) => {
      if (lineText(l) === want && (best < 0 || Math.abs(i + 1 - a.line) < Math.abs(best - a.line))) best = i + 1;
    });
    return best > 0 ? { state: "moved", line: best } : { state: "gone", why: `${a.file} no longer contains: ${want}` };
  }
}

/** Glob to RegExp: ** crosses folders, * does not. */
export function globRe(glob: string): RegExp {
  const g = glob.replace(/^\.\//, "").replace(/\/$/, "/**");
  const re = g.replace(/[.+^${}()|[\]\\?]/g, "\\$&").replace(/\*\*\/|\*\*|\*/g, (s) => (s === "**/" ? "(?:.*/)?" : s === "**" ? ".*" : "[^/]*"));
  return new RegExp(`^${re}$`);
}
