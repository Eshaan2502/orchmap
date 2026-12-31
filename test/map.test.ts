import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { applyProposal, parseAnswer } from "../src/agent-step.ts";
import { checkMap } from "../src/check.ts";
import { detect } from "../src/detect.ts";
import { formatMap, globRe, loadMap, saveMap, Sources } from "../src/mapfile.ts";
import { mergeScan } from "../src/merge.ts";
import { mapProblems, type OrchMap } from "../src/types.ts";
import { project } from "./helpers.ts";

const CODE = `export async function plan(client) {
  await client.messages.create({});
  enqueueJob("send", {});
}
`;
const scan = (dir: string): OrchMap => {
  const map: OrchMap = { version: 1, name: "t", parts: [], links: [] };
  mergeScan(map, detect(dir), new Sources(dir));
  return map;
};
const check = (dir: string, map: OrchMap) => checkMap(map, detect(dir, map), new Sources(dir));

test("a map survives saving and loading, and a second scan changes nothing", () => {
  const dir = project({ "a.ts": CODE });
  const map = scan(dir);
  const file = path.join(dir, "orchmap.json");
  saveMap(file, map);
  const again = loadMap(file);
  mergeScan(again, detect(dir), new Sources(dir));
  assert.equal(formatMap(again).replace(/ {2}"\$schema".*\n/g, ""), formatMap(map).replace(/ {2}"\$schema".*\n/g, ""));
});

test("edits to the map are kept when the code is scanned again", () => {
  const dir = project({ "a.ts": CODE });
  const map = scan(dir);
  Object.assign(map.parts.find((p) => p.id === "plan")!, { id: "planner", label: "The planner", origin: "confirmed" });
  map.links[0].from = "planner";
  const r = mergeScan(map, detect(dir), new Sources(dir));
  assert.deepEqual([r.parts, r.links], [0, 0]);
  assert.ok(map.parts.some((p) => p.id === "planner" && p.label === "The planner"));
});

test("check: moved lines pass, new and removed code fail, ignored parts pass", () => {
  const dir = project({ "a.ts": CODE });
  const map = scan(dir);
  assert.deepEqual(check(dir, map).errors, []);
  fs.writeFileSync(path.join(dir, "a.ts"), `// a new first line\n${CODE}`);
  const moved = check(dir, map);
  assert.deepEqual([moved.errors.length, moved.moved > 0], [0, true]);
  fs.writeFileSync(path.join(dir, "b.ts"), `export async function extra(client) { return client.messages.create({}); }`);
  assert.match(check(dir, map).errors.join(), /not on the map: model "extra"/);
  assert.deepEqual(check(dir, { ...map, ignore: ["extra"] }).errors, []);
  fs.rmSync(path.join(dir, "a.ts"));
  assert.match(check(dir, map).errors.join(), /a\.ts no longer exists/);
});

test("an agent's proposals are kept only with real proof", () => {
  const dir = project({ "a.ts": CODE });
  const map = scan(dir);
  const r = applyProposal(map, parseAnswer(`Here you go:
{"parts":[
 {"id":"reviewer","kind":"human","label":"Reviewer","source":{"file":"a.ts","line":9,"text":"enqueueJob(\\"send\\", {});"}},
 {"id":"ghost","kind":"store","label":"Ghost","source":{"file":"a.ts","line":1,"text":"not in the file"}},
 {"id":"outside","kind":"store","label":"Outside","source":{"file":"../../../../etc/hosts","line":1,"text":"##"}}],
"links":[{"from":"send","to":"reviewer","kind":"hands-off","source":{"file":"a.ts","line":3,"text":"enqueueJob(\\"send\\", {});"}},
 {"from":"send","to":"ghost","kind":"calls","source":{"file":"a.ts","line":3,"text":"enqueueJob(\\"send\\", {});"}}],
"summaries":{"plan":"Plans."}}`), new Sources(dir));
  assert.deepEqual([r.parts, r.links.length, r.dropped.length], [["reviewer"], 1, 3]);
  assert.equal(map.parts.find((p) => p.id === "reviewer")!.source!.line, 3);
  assert.equal(map.parts.find((p) => p.id === "plan")!.summary, "Plans.");
  assert.deepEqual(mapProblems(map), []);
});

test("a map with a loop, a stray link or a doubled id is refused", () => {
  const part = (id: string, parent?: string) => ({ id, parent, kind: "stage" as const, label: id, origin: "confirmed" as const });
  const bad = mapProblems({ version: 1, name: "x", parts: [part("a", "b"), part("b", "a"), part("c"), part("c")], links: [{ from: "a", to: "zz", kind: "calls", origin: "confirmed" }] }).join("\n");
  assert.match(bad, /sits inside itself/);
  assert.match(bad, /"zz" does not exist/);
  assert.match(bad, /share the id "c"/);
});

test("globs", () => {
  assert.ok(globRe("src/**").test("src/a/b.ts") && globRe("**/*.ts").test("a.ts") && globRe("src/*.ts").test("src/a.ts"));
  assert.ok(!globRe("src/*.ts").test("src/a/b.ts") && !globRe("src/a.ts").test("src/axts"));
});
