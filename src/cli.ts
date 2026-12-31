#!/usr/bin/env node
import fs from "node:fs";
import path from "node:path";
import { parseArgs } from "node:util";
import { agentPrompt, applyProposal, DEFAULT_COMMAND, parseAnswer, runAgent } from "./agent-step.ts";
import { checkMap } from "./check.ts";
import { detect, type Hint } from "./detect.ts";
import { readEvent, type RunEvent } from "./events.ts";
import { loadMap, MAP_FILE, saveMap, Sources } from "./mapfile.ts";
import { mergeScan, refreshAnchors } from "./merge.ts";
import { startServer } from "./server.ts";
import type { OrchMap } from "./types.ts";

const HELP = `orchmap: a map of your agent orchestration, drawn from the code

  orchmap scan [dir]        Find the parts and links; write or update ${MAP_FILE}
      --agent               Then have a coding agent (Claude Code) add what rules cannot see
      --agent-command "…"   Use another agent: it gets the prompt on stdin, answers JSON on stdout
      --include <glob>      Cover only these files (repeatable; remembered in the map)
      --exclude <glob>      Leave these out (repeatable; remembered in the map)
  orchmap prompt [dir]      Print that agent's prompt, to run it yourself
  orchmap apply <file> [dir]  Add the agent's answer from a file ("-" for stdin)
  orchmap check [dir]       Exit 1 when code and map disagree
      --fix                 Update line numbers that moved
  orchmap view [dir]        Open the map
      --events <file>       Also load a recorded run
  orchmap watch [dir]       The same page, and collect events from a running system
      --record <file>       Keep the events received, to replay later

  --map <file>              The map file (default: <dir>/${MAP_FILE})
  --port <n>                Default 4747
`;

async function main() {
  const { values: v, positionals } = parseArgs({
    allowPositionals: true,
    options: {
      agent: { type: "boolean" },
      "agent-command": { type: "string" },
      include: { type: "string", multiple: true },
      exclude: { type: "string", multiple: true },
      fix: { type: "boolean" },
      events: { type: "string" },
      record: { type: "string" },
      map: { type: "string" },
      port: { type: "string" },
      help: { type: "boolean", short: "h" },
    },
  });
  const [command, arg] = positionals;
  if (v.help || !command) return void console.log(HELP);
  const root = path.resolve((command === "apply" ? positionals[2] : arg) ?? ".");
  if (!fs.existsSync(root)) throw new Error(`${root} does not exist.`);
  const file = path.resolve(v.map ?? path.join(root, MAP_FILE));

  if (command === "scan") {
    const isNew = !fs.existsSync(file);
    const map: OrchMap = isNew ? { version: 1, name: path.basename(root), parts: [], links: [] } : loadMap(file);
    if (v.include) map.include = v.include;
    if (v.exclude) map.exclude = v.exclude;
    const src = new Sources(root);
    const found = detect(root, map);
    const r = mergeScan(map, found, src);
    saveMap(file, map);
    console.log(`Read ${found.files} files. ${isNew ? "Wrote" : "Updated"} ${rel(file)}: ${count(r.parts, "new part")}, ${count(r.links, "new link")}${r.moved ? `, ${count(r.moved, "line")} moved` : ""}.`);
    for (const p of r.lost) console.log(`  No longer found: ${p.id} (${p.source?.file}). Remove it from the map if it is gone.`);
    if (!map.parts.length) console.log("Nothing found. If your code reaches models through its own wrapper, name it in the map under detect.modelCalls.");
    if (v.agent || v["agent-command"]) await agentStep(map, found.hints, src, file, root, v["agent-command"]?.split(/\s+/).filter(Boolean));
    else if (found.hints.length && isNew) console.log(`Some leads need reading, not rules. "orchmap scan --agent" has Claude Code follow them.`);
    return;
  }
  if (command === "prompt") {
    const map = loadMap(file);
    return void console.log(agentPrompt(map, detect(root, map).hints));
  }
  if (command === "apply") {
    if (!arg) throw new Error("Which file? orchmap apply <file>");
    const map = loadMap(file);
    report(applyProposal(map, parseAnswer(fs.readFileSync(arg === "-" ? 0 : arg, "utf8")), new Sources(root)));
    return saveMap(file, map);
  }
  if (command === "check") {
    const map = loadMap(file);
    const src = new Sources(root);
    if (v.fix && refreshAnchors(map, src)) saveMap(file, map);
    const r = checkMap(map, detect(root, map), src);
    for (const e of r.errors) console.error(`✗ ${e}`);
    for (const w of r.warnings) console.warn(`! ${w}`);
    if (r.moved) console.log(`${count(r.moved, "line")} moved; "orchmap check --fix" updates the map.`);
    if (r.errors.length) {
      console.error(`\n${count(r.errors.length, "disagreement")} between code and map. Run "orchmap scan", or list what to leave out under "ignore".`);
      process.exitCode = 1;
    } else console.log(`The map agrees with the code: ${count(map.parts.length, "part")}, ${count(map.links.length, "link")}.`);
    return;
  }
  if (command === "view" || command === "watch") {
    const port = Number(v.port ?? 4747);
    if (!Number.isInteger(port) || port < 0 || port > 65535) throw new Error("--port must be a port number.");
    const s = await startServer({ mapFile: file, root, port, record: v.record && path.resolve(v.record), events: v.events ? readEvents(v.events) : [] });
    console.log(`${s.url}`);
    if (command === "watch") console.log(`Collecting. Start your system with ORCHMAP_URL=${s.url}\nor send OpenTelemetry with OTEL_EXPORTER_OTLP_ENDPOINT=${s.url} OTEL_EXPORTER_OTLP_PROTOCOL=http/json`);
    return;
  }
  throw new Error(`Unknown command "${command}".\n\n${HELP}`);
}

async function agentStep(map: OrchMap, hints: Hint[], src: Sources, file: string, root: string, command = DEFAULT_COMMAND) {
  console.log(`Asking ${command[0]} to read the code (read-only). This can take a few minutes.`);
  const answer = parseAnswer(await runAgent(command, agentPrompt(map, hints), root, 15 * 60_000));
  report(applyProposal(map, answer, src));
  saveMap(file, map);
}

function report(a: { parts: string[]; links: string[]; dropped: string[] }) {
  console.log(`Added ${count(a.parts.length, "proposed part")} and ${count(a.links.length, "proposed link")}, each with its proof found in the source.`);
  for (const d of a.dropped) console.log(`  Dropped ${d}`);
}

function readEvents(file: string): RunEvent[] {
  const out: RunEvent[] = [];
  fs.readFileSync(file, "utf8").split("\n").forEach((l, i) => {
    if (!l.trim()) return;
    let e: RunEvent | string;
    try {
      e = readEvent(JSON.parse(l));
    } catch {
      e = "not valid JSON";
    }
    if (typeof e === "string") throw new Error(`${file}:${i + 1}: ${e}`);
    out.push(e);
  });
  return out;
}

const count = (n: number, what: string) => `${n} ${what}${n === 1 ? "" : "s"}`;
const rel = (f: string) => path.relative(process.cwd(), f) || f;

main().catch((err) => {
  console.error(err instanceof Error ? err.message : err);
  process.exitCode = 1;
});
