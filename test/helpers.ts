import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { Detected } from "../src/detect.ts";

export function project(files: Record<string, string>): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "orchmap-"));
  for (const [f, text] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(dir, f)), { recursive: true });
    fs.writeFileSync(path.join(dir, f), text);
  }
  return dir;
}
export const kinds = (d: Detected) => Object.fromEntries(d.parts.map((p) => [p.id, p.kind]));
export const links = (d: Detected) => d.links.map((l) => `${l.from} ${l.kind} ${l.to}`).sort();
