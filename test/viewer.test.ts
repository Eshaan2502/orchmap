import assert from "node:assert/strict";
import test from "node:test";
import { layoutMap } from "../src/layout.ts";
import type { OrchMap, Part, PartKind } from "../src/types.ts";
import { entries, find, insideOf, neighbour, overview, runState, trace } from "../viewer/state.js";

const part = (id: string, kind: PartKind, parent?: string, x: Partial<Part> = {}): Part => ({ id, kind, label: id, origin: "confirmed", ...(parent ? { parent } : {}), ...x });
const MAP: OrchMap = {
  version: 1, name: "t",
  parts: [part("start", "human"), part("draft", "job"), part("write", "stage", "draft"), part("edit", "stage", "draft"), part("editor", "model", "edit", { label: "Edit", summary: "Improves the prose." }), part("approve", "human"), part("publish", "job"), part("db", "store"), ...["a", "b", "c", "d"].map((x) => part(x, "job"))],
  links: [["start", "draft", "hands-off"], ["write", "edit", "hands-off"], ["edit", "approve", "hands-off"], ["approve", "publish", "hands-off"], ["publish", "db", "writes"]].map(([from, to, kind]) => ({ from, to, kind, origin: "confirmed" })) as OrchMap["links"],
};
const parts = new Map(MAP.parts.map((p) => [p.id, p]));
const run = (...evs: Array<[string, string, number, object?]>) => runState(evs.map(([on, state, at, x]) => ({ on, part: on, state, at, id: on, run: "r", ...x })), parts);

test("what can lead to a part, through the boxes things sit in", () => {
  assert.deepEqual(trace(MAP, "publish", "from"), [["approve"], ["edit"], ["start", "write"]]);
  assert.deepEqual(trace(MAP, "start", "to"), [["draft"], ["edit", "approve"], ["publish"]]);
});

test("a loop in the map does not trace forever", () => {
  const loop = { ...MAP, links: [...MAP.links, { from: "publish", to: "start", kind: "hands-off", origin: "confirmed" }] } as OrchMap;
  assert.ok(!trace(loop, "publish", "from").flat().includes("publish"));
});

test("a run at a glance: the stage, not the job around it; a failure that was retried still shows", () => {
  const s = run(["draft", "running", 0], ["editor", "running", 1, { costUsd: 0.2 }], ["editor", "failed", 2, { error: "429" }], ["editor", "running", 3], ["editor", "done", 5], ["edit", "running", 6], ["approve", "waiting", 7]);
  const o = overview(s, parts);
  assert.deepEqual([o.failed, o.running, o.waiting, o.paid].map((x) => x.map((y: { id: string }) => y.id)), [["editor"], ["edit"], ["approve"], ["editor"]]);
  assert.equal(o.paid[0].ownCost, 0.2);
});

test("a closed box says what is wrong inside it", () => {
  const s = run(["draft", "running", 0], ["edit", "running", 1], ["editor", "running", 2], ["editor", "failed", 3], ["edit", "done", 4], ["draft", "done", 5]);
  assert.equal(insideOf(s, parts, "draft")?.id, "editor");
  assert.equal(insideOf(s, parts, "approve"), null);
});

test("finding: names first, then what a part does; and where to start", () => {
  assert.deepEqual(find(MAP, "edit").map((p: Part) => p.id).sort(), ["edit", "editor"]);
  assert.deepEqual(find(MAP, "prose").map((p: Part) => p.id), ["editor"]);
  assert.deepEqual(find(MAP, "  "), []);
  assert.deepEqual(entries(MAP), ["start"]);
});

test("parts nothing links to sit in a block below, overlapping nothing", async () => {
  const l = await layoutMap(MAP, new Set(["draft"]), new Set(["store"]));
  assert.equal(l.loose?.count, 4);
  const top = l.boxes.filter((b) => b.depth === 0);
  for (const a of top) for (const b of top) if (a !== b) assert.ok(a.x + a.w <= b.x || b.x + b.w <= a.x || a.y + a.h <= b.y || b.y + b.h <= a.y, `${a.id} over ${b.id}`);
  assert.equal(neighbour(l.boxes, l.boxes.find((b) => b.id === "approve")!, "ArrowRight")?.id, "publish");
});
