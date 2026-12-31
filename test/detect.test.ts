import assert from "node:assert/strict";
import test from "node:test";
import { detect } from "../src/detect.ts";
import { kinds, links, project } from "./helpers.ts";

test("the example: agent, tools, queue, stages and the person at the end", () => {
  const d = detect(new URL("../examples/newsroom", import.meta.url).pathname);
  assert.deepEqual(kinds(d), {
    reader_questions: "tool", search_archive: "tool", assign_story: "tool", "plan-day": "job", "write-story": "job",
    outline: "stage", write: "stage", review: "stage", "run-editor": "agent", "awaiting-approval": "human",
  });
  assert.deepEqual(links(d), [
    "assign_story hands-off outline", "assign_story hands-off write-story", "outline hands-off write", "review hands-off awaiting-approval", "write hands-off review",
  ].sort());
  assert.equal(d.parts.find((p) => p.id === "assign_story")!.parent, "run-editor");
  assert.equal(d.parts.find((p) => p.id === "write")!.parent, "write-story");
  assert.equal(d.parts.find((p) => p.id === "run-editor")!.parent, "plan-day");
});

test("a model call in a tool loop is an agent; one call is a model step", () => {
  const d = detect(project({
    "a.ts": `export async function chat(client, tools) { while (true) { const r = await client.chat.completions.create({ tools }); if (!r.tool_calls) return r; } }
export async function summarise(client) { return client.responses.create({ input: "x" }); }`,
  }));
  assert.deepEqual(kinds(d), { chat: "agent", summarise: "model" });
});

test("a retry loop alone does not make an agent", () => {
  const d = detect(project({ "a.ts": `export async function ask(client) { for (let i = 0; i < 3; i++) { try { return await client.messages.create({}); } catch {} } }` }));
  assert.deepEqual(kinds(d), { ask: "model" });
});

test("calls through a driver someone else builds, and through injected functions", () => {
  const d = detect(project({
    "driver.ts": `export interface ModelDriver { create(x: object): Promise<string> }
export function live(client): ModelDriver { return { async create(x) { return client.responses.create(x); } }; }`,
    "research.ts": `import type { ModelDriver } from "./driver";
export async function runResearch(x: { driver: ModelDriver }) { return x.driver.create({}); }`,
    "job.ts": `import { live } from "./driver"; import { runResearch } from "./research";
interface WriterDeps { research: () => Promise<string>; other: () => Promise<void> }
function liveDeps(): WriterDeps { return { research: () => runResearch({ driver: live(null) }), other: async () => {} }; }
async function stageResearch(deps: WriterDeps, row) { await deps.research(); row.save({ stage: "draft" }); }
async function stageDraft(deps: WriterDeps) { await deps.other(); }
export async function runWriter(row, deps = liveDeps()) {
  if (row.stage === "research") await stageResearch(deps, row);
  else if (row.stage === "draft") await stageDraft(deps);
}
export const HANDLERS = { "write": runWriter, "tidy": () => {} };`,
  }));
  assert.deepEqual(kinds(d), { "run-research": "model", write: "job", tidy: "job", research: "stage", draft: "stage" });
  assert.deepEqual(links(d), ["research hands-off draft"]);
  assert.equal(d.parts.find((p) => p.id === "run-research")!.parent, "research");
});

test("a queue name held in a constant in another file", () => {
  const d = detect(project({
    "names.ts": `export const SEND_JOB = "send-mail";`,
    "a.ts": `import { SEND_JOB } from "./names"; export async function plan(client) { await client.messages.create({}); enqueueJob(SEND_JOB, {}); }`,
  }));
  assert.deepEqual(links(d), ["plan hands-off send-mail"]);
});

test("a queue name chosen at run time becomes a lead, not a link", () => {
  const d = detect(project({ "a.ts": `const JOBS = { a: "job-a", b: "job-b" }; export function next(stage) { enqueueJob(JOBS[stage], {}); }` }));
  assert.equal(d.links.length, 0);
  assert.match(d.hints.find((h) => h.what === "enqueue")!.text, /job-a, job-b/);
});

test("LangGraph nodes, edges, conditions and goto", () => {
  const d = detect(project({
    "g.ts": `import { StateGraph, Command, START, END, interrupt } from "@langchain/langgraph";
async function plan(s) { return new Command({ goto: "search" }); }
async function search(s) { return {}; }
async function ask(s) { return interrupt("ok?"); }
const route = (s) => s.ok ? "ask" : "plan";
export const research = new StateGraph({}).addNode("plan", plan).addNode("search", search).addNode("ask", ask)
  .addEdge(START, "plan").addConditionalEdges("search", route).addEdge("ask", END);`,
  }));
  assert.deepEqual(links(d), ["ask waits-on ask-input", "plan hands-off search", "search hands-off ask", "search hands-off plan"]);
  assert.equal(d.parts.find((p) => p.id === "search")!.parent, "research");
});

test("Claude Agent SDK: subagents and granted tools", () => {
  const d = detect(project({
    "a.ts": `import { query } from "@anthropic-ai/claude-agent-sdk";
export async function review() { for await (const m of query({ prompt: "x", options: { allowedTools: ["Read", "Task"], agents: { critic: { description: "d", prompt: "p", tools: ["Grep"] } } } })) {} }`,
  }));
  assert.deepEqual(kinds(d), { critic: "agent", grep: "tool", review: "agent", read: "tool", task: "tool" });
  assert.deepEqual(links(d), ["review calls critic"]);
});

test("AI SDK tools take the name they are given in the tools object", () => {
  const d = detect(project({
    "a.ts": `import { generateText, tool } from "ai";
export const answer = async () => generateText({ prompt: "x", tools: { weather: tool({ description: "d", inputSchema: {}, execute: async () => 1 }) } });`,
  }));
  assert.deepEqual(d.parts.map((p) => [p.id, p.kind, p.parent]), [["weather", "tool", "answer"], ["answer", "agent", undefined]]);
});

test("wrappers named in the map are followed", () => {
  const files = { "a.ts": `import { llm } from "./x"; export async function title() { return llm.ask("x"); }` };
  assert.equal(detect(project(files)).parts.length, 0);
  assert.deepEqual(kinds(detect(project(files), { detect: { modelCalls: ["llm.ask"] } })), { title: "model" });
});

test("broken and odd files do not stop a scan", () => {
  const d = detect(project({ "a.ts": "export function (((", "b.ts": "", "c.js": "const x = { name: 'a', description: 1 }", "d.test.ts": "client.messages.create({})" }));
  assert.equal(d.parts.length, 0);
});

test("a row written straight into a jobs table is a handoff", () => {
  const d = detect(project({ "a.ts": `const PUBLISH = "publish-post"; export async function plan(client, db, jobs) { await client.messages.create({}); db.insert(jobs).values({ type: PUBLISH, status: "pending" }).run(); }` }));
  assert.deepEqual(links(d), ["plan hands-off publish-post"]);
});
