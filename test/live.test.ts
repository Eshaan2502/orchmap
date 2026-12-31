import assert from "node:assert/strict";
import http from "node:http";
import path from "node:path";
import test from "node:test";
import { Places, type RunEvent } from "../src/events.ts";
import { layoutMap } from "../src/layout.ts";
import { saveMap } from "../src/mapfile.ts";
import { OtelReader } from "../src/otel.ts";
import { emit, flush, inRun, step } from "../src/run.ts";
import { startServer } from "../src/server.ts";
import type { OrchMap, Part } from "../src/types.ts";
import { runState, travelled } from "../viewer/state.js";
import { project } from "./helpers.ts";

const part = (id: string, kind: Part["kind"], parent?: string, names?: string[]): Part => ({ id, kind, label: id, parent, names, origin: "confirmed" });
const MAP: OrchMap = {
  version: 1, name: "t",
  parts: [part("job", "job"), part("a", "agent", "job"), part("b", "agent", "job"), part("a.fetch", "tool", "a", ["fetch"]), part("b.fetch", "tool", "b", ["fetch"])],
  links: [{ from: "a", to: "b", kind: "hands-off", origin: "confirmed" }],
};
const parts = new Map(MAP.parts.map((p) => [p.id, p]));
const placed = (...evs: Array<Partial<RunEvent> & { on: string | null }>) => evs.map((e, i) => ({ run: "r", part: "x", state: "running", at: i * 100, seq: i, ...e }));

test("a shared tool name is placed by the agent it runs inside", () => {
  const p = new Places(MAP);
  assert.equal(p.find("fetch", "b").on, "b.fetch");
  assert.equal(p.find("a.fetch").on, "a.fetch");
  assert.match(p.find("fetch").why!, /a\.fetch or b\.fetch/);
  assert.match(p.find("nope").why!, /nothing on the map/);
});

test("state: overlapping runs of one part, failure, and what a box shows for its insides", () => {
  const s = runState(placed({ on: "a", id: "1" }, { on: "a", id: "2" }, { on: "a", id: "1", state: "done" }, { on: "a.fetch", state: "note", costUsd: 0.5 }), parts);
  assert.equal(s.parts.get("a").state, "running");
  assert.equal(s.parts.get("job").state, "running");
  assert.equal(s.parts.get("job").costUsd, 0.5);
  const t = runState(placed({ on: "a", id: "1" }, { on: "a", id: "1", state: "failed", error: "boom" }, { on: "b", id: "2", state: "waiting" }, { on: null, part: "ghost" }), parts);
  assert.deepEqual([t.parts.get("a").state, t.parts.get("a").error, t.parts.get("b").state, t.parts.get("job").state], ["failed", "boom", "waiting", "waiting"]);
  assert.equal(t.unmapped.get("ghost").count, 1);
  assert.ok(travelled(t, "a", "b") && !travelled(t, "b", "a"));
});

test("OpenTelemetry: tools find their agent even when the agent's span comes last", () => {
  const span = (spanId: string, parentSpanId: string, name: string, attrs: Record<string, string | number>, extra = {}) => ({
    traceId: "t", spanId, parentSpanId, name, startTimeUnixNano: "1700000000000000000", endTimeUnixNano: "1700000001000000000",
    attributes: Object.entries(attrs).map(([key, v]) => ({ key, value: typeof v === "string" ? { stringValue: v } : { intValue: String(v) } })), ...extra,
  });
  const body = (...spans: object[]) => ({ resourceSpans: [{ scopeSpans: [{ spans }] }] });
  const r = new OtelReader();
  assert.equal(r.read(body(span("c", "a", "chat gpt", { "gen_ai.operation.name": "chat", "gen_ai.usage.input_tokens": 12 }))).length, 0);
  const out = r.read(body(
    span("f", "a", "execute_tool fetch", { "gen_ai.operation.name": "execute_tool", "gen_ai.tool.name": "fetch" }, { status: { code: 2, message: "404" } }),
    span("a", "", "invoke_agent b", { "gen_ai.operation.name": "invoke_agent", "gen_ai.agent.name": "b" }),
  ));
  assert.deepEqual(out.map((e) => [e.part, e.state, e.within ?? null]), [["b", "note", null], ["fetch", "running", "b"], ["fetch", "failed", "b"], ["b", "running", null], ["b", "done", null]]);
  assert.equal(out[0].tokensIn, 12);
  assert.equal(out[2].at! - out[1].at!, 1000);
});

test("layout: every part shown once, tools as chips, closing a box lifts its links", async () => {
  const open = await layoutMap(MAP);
  assert.deepEqual(open.boxes.map((b) => [b.id, b.chips]), [["job", []], ["a", ["a.fetch"]], ["b", ["b.fetch"]]]);
  assert.equal(open.wires.length, 1);
  assert.ok(open.wires[0].points.length >= 2);
  const [job, a, b] = open.boxes;
  assert.ok(a.x >= job.x && b.x + b.w <= job.x + job.w + 1 && b.x >= a.x + a.w);
  const shut = await layoutMap(MAP, new Set(["job"]));
  assert.deepEqual([shut.boxes.length, shut.wires.length], [1, 0]);
  const noJobs = await layoutMap(MAP, new Set(), new Set(["job"]));
  assert.deepEqual([noJobs.boxes.map((b) => b.id), noJobs.wires.length], [["a", "b"], 1]);
});

const request = (port: number, o: http.RequestOptions, body = "") =>
  new Promise<{ status: number; text: string }>((resolve, reject) => {
    const r = http.request({ host: "127.0.0.1", port, ...o }, (res) => {
      let text = "";
      res.on("data", (d) => (text += d));
      res.on("end", () => resolve({ status: res.statusCode!, text }));
    });
    r.on("error", reject);
    r.end(body);
  });

test("the helper reaches the server, and other sites do not", async () => {
  const dir = project({ "x.ts": "" });
  const mapFile = path.join(dir, "orchmap.json");
  saveMap(mapFile, MAP);
  const s = await startServer({ mapFile, root: dir, port: 0 });
  try {
    process.env.ORCHMAP_URL = s.url.replace("localhost", "127.0.0.1");
    await assert.rejects(inRun("r1", () => step("a", async () => {
      await step("fetch", () => 1);
      throw new Error("boom");
    })), /boom/);
    emit({ run: "r1", part: "ghost", state: "note" });
    await flush();
    const events = await new Promise<Array<{ on: string | null; state: string }>>((resolve, reject) => {
      http.get(`${process.env.ORCHMAP_URL}/stream`, (res) => {
        let text = "";
        res.on("data", (d) => {
          text += d;
          if (!text.includes("\n\n")) return;
          resolve(JSON.parse(text.split("data: ")[1].split("\n\n")[0]));
          res.destroy();
        });
      }).on("error", reject);
    });
    assert.deepEqual(events.map((e) => [e.on, e.state]), [["a", "running"], ["a.fetch", "running"], ["a.fetch", "done"], ["a", "failed"], [null, "note"]]);

    const json = { "content-type": "application/json" };
    assert.equal((await request(s.port, { path: "/api/map", headers: { host: "evil.example" } })).status, 403);
    assert.equal((await request(s.port, { path: "/events", method: "POST", headers: { ...json, origin: "https://evil.example" } }, "[]")).status, 403);
    assert.equal((await request(s.port, { path: "/events", method: "POST", headers: { "content-type": "text/plain" } }, "[]")).status, 415);
    assert.equal((await request(s.port, { path: "/events", method: "POST", headers: json }, "{")).status, 400);
    assert.equal((await request(s.port, { path: "/%2e%2e/package.json" })).status, 404);
    assert.equal((await request(s.port, { path: "/" })).status, 200);
  } finally {
    delete process.env.ORCHMAP_URL;
    await s.close();
  }
});

test("without ORCHMAP_URL the helper only runs the function", async () => {
  assert.equal(await step("a", () => 7), 7);
  await flush();
});
