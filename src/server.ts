/**
 * The local page and the collector behind it. Listens on this machine only,
 * and answers no request that another website or host name could have sent.
 */

import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { type PlacedEvent, readEvent, type RunEvent, RunLog } from "./events.ts";
import { type Layout, layoutMap } from "./layout.ts";
import { loadMap, Sources } from "./mapfile.ts";
import { OtelReader } from "./otel.ts";
import type { OrchMap } from "./types.ts";

const VIEWER = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "viewer");
const PAGES: Record<string, [string, string]> = {
  "/": ["index.html", "text/html; charset=utf-8"],
  "/app.js": ["app.js", "text/javascript; charset=utf-8"],
  "/state.js": ["state.js", "text/javascript; charset=utf-8"],
  "/style.css": ["style.css", "text/css; charset=utf-8"],
};
const MAX_BODY = 5_000_000;
const LOCAL = /^(localhost|127\.0\.0\.1|\[::1\])(:\d+)?$/;

export interface ServerOptions {
  mapFile: string;
  root: string;
  port: number;
  /** Append every event received to this file, to replay or share later. */
  record?: string;
  /** Events to start with. */
  events?: RunEvent[];
}

export interface RunningServer {
  url: string;
  port: number;
  add(e: RunEvent): void;
  close(): Promise<void>;
}

export async function startServer(o: ServerOptions): Promise<RunningServer> {
  let map: OrchMap = loadMap(o.mapFile);
  const log = new RunLog(map);
  const otel = new OtelReader();
  const listeners = new Set<http.ServerResponse>();
  const layouts = new Map<string, Promise<Layout>>();
  const send = (event: string, data: unknown) => {
    for (const r of listeners) r.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
  };
  let batch: PlacedEvent[] = [];
  let timer: NodeJS.Timeout | null = null;
  const add = (e: RunEvent) => {
    batch.push(log.add(e));
    if (o.record) fs.appendFileSync(o.record, `${JSON.stringify({ at: Date.now(), ...e })}\n`);
    timer ??= setTimeout(() => {
      timer = null;
      send("events", batch);
      batch = [];
    }, 50);
  };
  for (const e of o.events ?? []) log.add(e);

  const onMapChange = () => {
    let next: OrchMap;
    try {
      next = loadMap(o.mapFile);
    } catch {
      return; // half-saved, or being edited; the last good map stays up
    }
    if (JSON.stringify(next) === JSON.stringify(map)) return;
    map = next;
    layouts.clear();
    log.setMap(map);
    send("map", {});
  };
  fs.watchFile(o.mapFile, { interval: 700 }, onMapChange);

  const server = http.createServer((req, res) => {
    handle(req, res).catch((err) => {
      if (!res.headersSent) json(res, 500, { error: err instanceof Error ? err.message : String(err) });
      else res.end();
    });
  });

  async function handle(req: http.IncomingMessage, res: http.ServerResponse) {
    const url = new URL(req.url ?? "/", "http://localhost");
    const origin = req.headers.origin;
    if (!LOCAL.test(req.headers.host ?? "") || (origin && !LOCAL.test(origin.replace(/^https?:\/\//, "")))) return json(res, 403, { error: "This server answers only this machine." });
    res.setHeader("X-Content-Type-Options", "nosniff");
    res.setHeader("Content-Security-Policy", "default-src 'self'; style-src 'self' 'unsafe-inline'; frame-ancestors 'none'");
    if (req.method === "POST") return receive(url.pathname, req, res);
    if (req.method !== "GET") return json(res, 405, { error: "GET or POST only." });
    const page = PAGES[url.pathname];
    if (page) {
      res.writeHead(200, { "content-type": page[1], "cache-control": "no-store" });
      return void res.end(fs.readFileSync(path.join(VIEWER, page[0])));
    }
    if (url.pathname === "/api/map") return json(res, 200, { map, root: o.root });
    if (url.pathname === "/api/layout") {
      const closed = (url.searchParams.get("closed") ?? "").split(",").filter(Boolean).sort();
      const hide = (url.searchParams.get("hide") ?? "").split(",").filter(Boolean).sort();
      const k = `${closed.join(",")}|${hide.join(",")}`;
      if (layouts.size > 100) layouts.clear();
      if (!layouts.has(k)) layouts.set(k, layoutMap(map, new Set(closed), new Set(hide)));
      return json(res, 200, await layouts.get(k));
    }
    if (url.pathname === "/api/source") return source(url.searchParams, res);
    if (url.pathname === "/stream") {
      res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-store", connection: "keep-alive" });
      res.write(`event: events\ndata: ${JSON.stringify([...log.runs.values()].flat())}\n\n`);
      listeners.add(res);
      req.on("close", () => listeners.delete(res));
      return;
    }
    json(res, 404, { error: "Not found." });
  }

  /** Lines around a part's or link's proof. Only files the map names can be read. */
  function source(q: URLSearchParams, res: http.ServerResponse) {
    const x = q.has("part") ? map.parts.find((p) => p.id === q.get("part")) : map.links[Number(q.get("link"))];
    if (!x?.source) return json(res, 404, { error: "No source on the map for this." });
    const src = new Sources(o.root);
    const s = src.locate(x.source);
    const lines = src.lines(x.source.file);
    if (!lines) return json(res, 404, { error: `${x.source.file} cannot be read.` });
    const line = s.state === "moved" ? s.line : x.source.line;
    const from = Math.max(1, line - 4);
    json(res, 200, { file: x.source.file, line, from, state: s.state, path: path.join(o.root, x.source.file), lines: lines.slice(from - 1, line + 14) });
  }

  async function receive(to: string, req: http.IncomingMessage, res: http.ServerResponse) {
    if (to !== "/events" && to !== "/v1/traces") return json(res, 404, { error: "Not found." });
    if (!/^application\/json\b/.test(req.headers["content-type"] ?? "")) return json(res, 415, { error: "Send JSON. For OpenTelemetry, set OTEL_EXPORTER_OTLP_PROTOCOL=http/json." });
    const chunks: Buffer[] = [];
    let size = 0;
    for await (const c of req) {
      size += (c as Buffer).length;
      if (size > MAX_BODY) return json(res, 413, { error: "Too large; 5 MB at most." });
      chunks.push(c as Buffer);
    }
    let body: unknown;
    try {
      body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    } catch {
      return json(res, 400, { error: "Not valid JSON." });
    }
    if (to === "/v1/traces") {
      for (const e of otel.read(body)) add(e);
      return json(res, 200, {});
    }
    const problems: string[] = [];
    let taken = 0;
    for (const [i, x] of (Array.isArray(body) ? body : [body]).entries()) {
      const e = readEvent(x);
      if (typeof e === "string") problems.push(`event ${i}: ${e}`);
      else {
        add(e);
        taken++;
      }
    }
    json(res, problems.length && !taken ? 400 : 200, { taken, problems });
  }

  await new Promise<void>((resolve, reject) => {
    server.once("error", (e: NodeJS.ErrnoException) => reject(e.code === "EADDRINUSE" ? new Error(`Port ${o.port} is taken. Pass another with --port.`) : e));
    server.listen(o.port, "127.0.0.1", resolve);
  });
  const port = (server.address() as { port: number }).port;
  return {
    url: `http://localhost:${port}`,
    port,
    add,
    close: () => {
      fs.unwatchFile(o.mapFile, onMapChange);
      if (timer) clearTimeout(timer);
      for (const r of listeners) r.end();
      return new Promise((r) => {
        server.close(() => r());
        server.closeAllConnections();
      });
    },
  };
}

function json(res: http.ServerResponse, status: number, body: unknown) {
  res.writeHead(status, { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" });
  res.end(JSON.stringify(body));
}
