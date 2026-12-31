/**
 * The rules that need no model. Each finds one kind of part from syntax, then
 * references are followed from every part's own code to see which other parts
 * it reaches. Whatever a rule cannot settle becomes a hint, not a guess.
 */

import ts from "typescript";
import { type Decl, hasProp, Project, prop, propName, unwrap, walk } from "./project.ts";
import { type Anchor, type Link, type LinkKind, linkKey, type OrchMap, type Part, type PartKind } from "./types.ts";

export interface Hint {
  what: "prompt" | "enqueue" | "stage-type" | "table" | "wait";
  text: string;
  source: Anchor;
}

export interface Detected {
  parts: Part[];
  links: Link[];
  hints: Hint[];
  files: number;
}

/** A part while it is being found: `entry` is the code its references are followed from. */
interface Found {
  kind: PartKind;
  name: string;
  label: string;
  entry: ts.Node | null;
  anchor: Anchor;
  parent?: Found;
  names: Set<string>;
}

interface Site {
  node: ts.Node;
  kind: LinkKind;
  to: () => Found[];
}

const STAGE_NAME = /(stage|step|phase)$/i;
const TERMINAL = /^(done|failed|error|cancelled|canceled|complete|completed|idle|finished)$/i;
const HUMAN_STATUS = /^(awaiting|needs|pending|waiting[-_ ]for)[-_ ]?(approval|review|human|confirmation|input)/i;
const SDK_CALL = /\.(messages\.(create|stream|parse)|responses\.(create|parse|stream)|completions\.(create|parse|stream)|generateContent(Stream)?|toolRunner)$/;
const AI_SDK = new Set(["generateText", "streamText", "generateObject", "streamObject"]);
const TOOL_BODY = ["schema", "parameters", "input_schema", "inputSchema", "run", "execute", "handler", "func", "invoke"];
const ENQUEUE = /^(enqueue\w*|(add|push|queue|schedule|dispatch|create)(Job|Task)\w*)$/i;
const REGISTRY_NAME = /(handlers|processors|workers|jobs|tasks)$/i;
const AGENT_CLASS = new Set(["Agent", "ToolLoopAgent", "LlmAgent", "RealtimeAgent"]);
const AGENT_FACTORY = new Set(["createReactAgent", "createAgent", "createDeepAgent", "createSupervisor"]);

export const slug = (s: string) => s.replace(/([a-z0-9])([A-Z])/g, "$1-$2").replace(/([A-Z]+)([A-Z][a-z])/g, "$1-$2").replace(/[^A-Za-z0-9_]+/g, "-").replace(/^-+|-+$/g, "").toLowerCase() || "part";

export function humanise(name: string): string {
  const words = name.replace(/([a-z0-9])([A-Z])/g, "$1 $2").replace(/([A-Z]+)([A-Z][a-z])/g, "$1 $2").replace(/[-_]+/g, " ").trim().split(/\s+/);
  if (words.length > 1 && /^(run|execute|do|call|handle)$/i.test(words[0])) words.shift();
  const s = words.map((w) => (/^[A-Z0-9]{2,}$/.test(w) ? w : w.toLowerCase())).join(" ");
  return s.charAt(0).toUpperCase() + s.slice(1);
}

const calleeName = (c: ts.CallExpression | ts.NewExpression): string => {
  const e = c.expression;
  return ts.isIdentifier(e) ? e.text : ts.isPropertyAccessExpression(e) ? e.name.text : "";
};
/** `builder` in web-search/index.ts is better called web-search. */
function tellingName(name: string, file: string): string {
  if (!/^(builder|graph|workflow|graphBuilder|app|agent|main|index|default)$/i.test(name)) return name;
  const bits = file.replace(/\.\w+$/, "").split("/");
  while (bits.length > 1 && /^(index|main|graph|agent|agents|src|server|app|lib)$/i.test(bits[bits.length - 1])) bits.pop();
  return bits[bits.length - 1] || name;
}
const isFn = (n: ts.Node): n is ts.FunctionLikeDeclaration => ts.isFunctionDeclaration(n) || ts.isArrowFunction(n) || ts.isFunctionExpression(n) || ts.isMethodDeclaration(n);
const inside = (n: ts.Node, outer: ts.Node) => n.getSourceFile() === outer.getSourceFile() && n.pos >= outer.pos && n.end <= outer.end;

export function detect(root: string, cfg: Pick<OrchMap, "include" | "exclude" | "detect"> = {}): Detected {
  const p = new Project(root, cfg);
  const found: Found[] = [];
  const sites: Site[] = [];
  const hints: Hint[] = [];
  const add = (f: Omit<Found, "names" | "anchor"> & { names?: string[]; at: ts.Node }): Found => {
    const x: Found = { kind: f.kind, name: f.name, label: f.label, entry: f.entry, parent: f.parent, anchor: p.anchor(f.at), names: new Set([f.name, ...(f.names ?? [])]) };
    found.push(x);
    return x;
  };
  const hint = (what: Hint["what"], text: string, at: ts.Node) => hints.push({ what, text, source: p.anchor(at) });

  // One pass over every node, so each rule stays a few lines.
  const calls: Array<ts.CallExpression | ts.NewExpression> = [];
  const objects: ts.ObjectLiteralExpression[] = [];
  const branches: Array<{ value: string; variable: string; body: ts.Node; at: ts.Node }> = [];
  for (const { sf } of p.files.values()) {
    const tsx = /x$/.test(sf.fileName);
    walk(sf, (n) => {
      if (ts.isCallExpression(n) || ts.isNewExpression(n)) calls.push(n);
      else if (ts.isObjectLiteralExpression(n)) objects.push(n);
      else if (ts.isTypeAliasDeclaration(n) && STAGE_NAME.test(n.name.text) && ts.isUnionTypeNode(n.type)) hint("stage-type", n.type.getText().replace(/\s+/g, " ").slice(0, 200), n);
      else if (ts.isVariableDeclaration(n) && ts.isIdentifier(n.name) && /(SYSTEM|PROMPT|INSTRUCTIONS)/.test(n.name.text)) hint("prompt", n.name.text, n);
      else if (!tsx && ts.isIfStatement(n)) {
        const c = equality(n.expression);
        if (c) branches.push({ ...c, body: n.thenStatement, at: n.expression });
      } else if (!tsx && ts.isSwitchStatement(n)) {
        const v = lastName(n.expression);
        if (v) for (const c of n.caseBlock.clauses) if (ts.isCaseClause(c) && ts.isStringLiteralLike(c.expression) && c.statements.length) branches.push({ value: c.expression.text, variable: v, body: c, at: c });
      }
    });
  }

  // --- Injected functions: `deps.research(...)` leads to the `research:` entry of a …Deps object.
  const injected = new Map<string, Decl[]>();
  for (const o of objects) {
    const d = p.declOf(o);
    if (!d || !/deps|services|container/i.test(`${d.name} ${returnType(d.node) ?? ""}`)) continue;
    for (const m of o.properties) {
      const name = propName(m);
      const node = ts.isPropertyAssignment(m) ? unwrap(m.initializer) : ts.isMethodDeclaration(m) ? m : null;
      if (!name || !node || !(isFn(node) || ts.isIdentifier(node))) continue;
      injected.set(name, [...(injected.get(name) ?? []), { file: d.file, name: `${d.name}.${name}`, node }]);
    }
  }

  // --- Tools
  const toolEntries = new Set<ts.Node>();
  const addTool = (name: string, entry: ts.Node, at: ts.Node) => {
    if (toolEntries.has(entry)) return;
    toolEntries.add(entry);
    add({ kind: "tool", name, label: name, entry, at });
  };
  for (const o of objects) {
    const name = p.strings(prop(o, "name"));
    if (name.length !== 1 || !hasProp(o, "description") || !hasProp(o, ...TOOL_BODY)) continue;
    // An agent definition also has a name and a description.
    if (hasProp(o, "instructions", "handoffs", "model")) continue;
    const call = ts.isCallExpression(o.parent) ? o.parent : null;
    addTool(name[0], call ?? o, prop(o, "name")!.parent);
  }
  for (const c of calls) {
    if (!ts.isCallExpression(c)) continue;
    const fn = calleeName(c);
    const [a, b] = c.arguments;
    if (!a) continue;
    if (/^(tool|registerTool)$/.test(fn) && ts.isStringLiteralLike(a) && c.arguments.length >= 3) addTool(a.text, c, c);
    else if (fn === "tool" && ts.isObjectLiteralExpression(a) && !b && hasProp(a, "inputSchema", "parameters")) {
      const owner = c.parent;
      const name = ts.isPropertyAssignment(owner) ? propName(owner) : ts.isVariableDeclaration(owner) && ts.isIdentifier(owner.name) ? owner.name.text : null;
      if (name && !hasProp(a, "name")) addTool(name, c, ts.isPropertyAssignment(owner) || ts.isVariableDeclaration(owner) ? owner : c);
    }
  }

  // --- Queues: handler registries, workers, and the calls that put work on them
  const jobs = new Map<string, Found>();
  const registries = new Set<ts.Node>();
  const addJob = (name: string, entry: ts.Node | null, at: ts.Node) => {
    const old = jobs.get(name);
    if (!old) jobs.set(name, add({ kind: "job", name, label: humanise(name), entry, at }));
    else if (!old.entry && entry) {
      old.entry = entry;
      old.anchor = p.anchor(at);
    }
  };
  for (const o of objects) {
    const v = o.parent;
    if (!ts.isVariableDeclaration(v) || !ts.isIdentifier(v.name)) continue;
    if (!REGISTRY_NAME.test(v.name.text) && !/Handler|Processor/.test(v.type?.getText() ?? "")) continue;
    const entries = o.properties.filter((m) => propName(m) && (ts.isMethodDeclaration(m) || (ts.isPropertyAssignment(m) && (isFn(unwrap(m.initializer)) || ts.isIdentifier(unwrap(m.initializer))))));
    if (entries.length < 2 || entries.length !== o.properties.length) continue;
    registries.add(v);
    for (const m of entries) addJob(propName(m)!, m, m);
  }
  for (const c of calls) {
    const fn = calleeName(c);
    const args = c.arguments ?? ([] as unknown as ts.NodeArray<ts.Expression>);
    if (ts.isNewExpression(c) && fn === "Worker" && args[1] && p.importedFrom(c.getSourceFile().fileName, "Worker") === "bullmq") for (const n of p.strings(args[0])) addJob(n, args[1], c);
    if (fn === "createFunction" && args.length >= 2 && ts.isObjectLiteralExpression(args[0])) for (const n of p.strings(prop(args[0], "id"))) addJob(n, args[args.length - 1], c);
  }
  for (const c of calls) {
    if (!ts.isCallExpression(c) || !c.arguments[0]) continue;
    const fn = calleeName(c);
    const viaQueue = fn === "add" && ts.isPropertyAccessExpression(c.expression) && /queue$/i.test(lastName(c.expression.expression) ?? "");
    // db.insert(jobs).values({ type: "send" }), db.job.create({ data: { type: "send" } })
    const row = rowOf(c);
    if (!viaQueue && !row && !ENQUEUE.test(fn) && !matchesCall(c, cfg.detect?.enqueueCalls)) continue;
    const arg = row ?? unwrap(c.arguments[0]);
    const names = p.strings(arg);
    if (!names.length || ts.isElementAccessExpression(arg)) {
      if (names.length) hint("enqueue", `${fn} queues one of: ${names.join(", ")} (chosen at run time)`, c);
      continue;
    }
    for (const n of names) addJob(n, null, c);
    sites.push({ node: c, kind: "hands-off", to: () => names.map((n) => jobs.get(n)!) });
    if (/delay|notBefore|runAt/i.test(c.arguments.slice(1).map((a) => a.getText()).join(" "))) hint("wait", `${names.join(", ")} is queued with a delay`, c);
  }

  // --- Stages: code that picks what to do next by comparing a stage, step or phase
  const groups = new Map<ts.Node, typeof branches>();
  for (const b of branches) {
    if (!STAGE_NAME.test(b.variable) || TERMINAL.test(b.value) || !p.refs(b.body).length) continue;
    const d = p.declOf(b.body)?.node;
    if (d) groups.set(d, [...(groups.get(d) ?? []), b]);
  }
  /** The function a stage starts with, so one stage calling into another reads as a link. */
  const stageOwner = new Map<ts.Node, Found>();
  const starts: ts.Node[] = [];
  for (const all of groups.values()) {
    const bs = all.filter((b, i) => all.findIndex((x) => x.value === b.value) === i);
    if (bs.length < 2) continue;
    const mine = new Map<string, Found>();
    for (const b of bs) mine.set(b.value, add({ kind: "stage", name: b.value, label: humanise(b.value), entry: b.body, at: b.at }));
    for (const b of bs) {
      const first = p.refs(b.body)[0]?.decl.node;
      if (first && !stageOwner.has(first)) stageOwner.set(first, mine.get(b.value)!);
      if (first) starts.push(first);
    }
    // `{ stage: "draft" }` written while a stage runs is the move to that stage.
    for (const o of objects) {
      if (isDefault(o)) continue;
      const vals = p.strings(prop(o, bs[0].variable)).filter((v) => mine.has(v));
      if (vals.length) sites.push({ node: o, kind: "hands-off", to: () => vals.map((v) => mine.get(v)!) });
    }
  }

  // A helper the other stages also use (a row update, say) is nobody's first step.
  for (const s of new Set(starts)) if (starts.some((o) => o !== s && p.refs(o).some((x) => x.decl.node === s))) stageOwner.delete(s);

  // --- LangGraph
  const graphs = new Map<ts.Node, Found>();
  const nodes = new Map<Found, Map<string, Found>>();
  for (const c of calls) {
    const args = c.arguments;
    if (!ts.isCallExpression(c) || calleeName(c) !== "addNode" || !args?.[0]) continue;
    const scope = p.declOf(c);
    const key = scope?.node ?? c.getSourceFile();
    if (!graphs.has(key)) {
      const name = tellingName(scope?.name ?? "graph", c.getSourceFile().fileName);
      graphs.set(key, add({ kind: "group", name, label: humanise(name), entry: null, at: scope?.node ?? c }));
      nodes.set(graphs.get(key)!, new Map());
    }
    const g = graphs.get(key)!;
    const node = (name: string, entry: ts.Node, at: ts.Node) => {
      if (!nodes.get(g)!.has(name)) nodes.get(g)!.set(name, add({ kind: "stage", name, label: humanise(name), entry, parent: g, at }));
    };
    const name = p.strings(args[0]);
    if (name.length === 1 && args[1]) node(name[0], args[1], args[0]);
    else if (ts.isObjectLiteralExpression(args[0])) for (const m of args[0].properties) if (propName(m)) node(propName(m)!, m, m);
  }
  const graphLinks: Array<{ from: Found; to: Found; at: ts.Node; label?: string }> = [];
  for (const c of calls) {
    const fn = calleeName(c);
    if (!ts.isCallExpression(c) || !/^add(Conditional)?Edges?$/.test(fn)) continue;
    const g = graphs.get(p.declOf(c)?.node ?? c.getSourceFile());
    if (!g) continue;
    const own = nodes.get(g)!;
    const [a, b, d] = c.arguments;
    const from = (a && ts.isArrayLiteralExpression(a) ? a.elements.flatMap((e) => p.strings(e)) : p.strings(a)).flatMap((n) => own.get(n) ?? []);
    if (fn === "addEdge") for (const f of from) for (const n of p.strings(b)) if (own.has(n)) graphLinks.push({ from: f, to: own.get(n)!, at: a });
    if (fn !== "addConditionalEdges" || !b) continue;
    const to = new Set<string>();
    if (d) walk(d, (n) => void (ts.isStringLiteralLike(n) && !(ts.isPropertyAssignment(n.parent) && n.parent.name === n) && to.add(n.text)));
    else for (const x of [b, ...p.refs(b).map((r) => r.decl.node)]) walk(x, (n) => void (ts.isStringLiteralLike(n) && to.add(n.text)));
    for (const f of from) for (const n of to) if (own.has(n)) graphLinks.push({ from: f, to: own.get(n)!, at: a, label: "if" });
  }
  for (const own of nodes.values()) {
    // new Command({ goto: "x" }) and new Send("x", …) inside a node.
    for (const o of objects) {
      const goto = prop(o, "goto");
      if (!goto) continue;
      const vals = (ts.isArrayLiteralExpression(goto) ? goto.elements.flatMap((e) => p.strings(e)) : p.strings(goto)).filter((v) => own.has(v));
      if (vals.length) sites.push({ node: o, kind: "hands-off", to: () => vals.map((v) => own.get(v)!) });
    }
  }

  // --- Declared agents: OpenAI Agents SDK, AI SDK agents, LangChain, Claude Agent SDK subagents
  const agentEntries = new Set<ts.Node>();
  for (const c of calls) {
    const fn = calleeName(c);
    const o = c.arguments?.[0];
    if (!(ts.isNewExpression(c) ? AGENT_CLASS.has(fn) : AGENT_FACTORY.has(fn)) || !o || !ts.isObjectLiteralExpression(o)) continue;
    const owner = ownerName(c);
    const name = p.strings(prop(o, "name") ?? prop(o, "id"))[0] ?? owner ?? fn;
    agentEntries.add(c);
    add({ kind: "agent", name, label: humanise(name), entry: c, at: c, names: owner ? [owner] : [] });
  }
  const subagents: Found[] = [];
  for (const o of objects) {
    if (!ts.isPropertyAssignment(o.parent) || propName(o.parent) !== "agents") continue;
    for (const m of o.properties) {
      const name = propName(m);
      if (!name || !ts.isPropertyAssignment(m) || !ts.isObjectLiteralExpression(m.initializer) || !hasProp(m.initializer, "prompt")) continue;
      const f = add({ kind: "agent", name, label: humanise(name), entry: m.initializer, at: m });
      subagents.push(f);
      sites.push({ node: o.parent, kind: "calls", to: () => [f] });
      builtins(m.initializer, "tools", f);
    }
  }
  /** Tools granted by name ("Read", "Bash"): they have no definition in this codebase. */
  function builtins(o: ts.ObjectLiteralExpression, key: string, parent: Found) {
    const list = prop(o, key);
    if (!list || !ts.isArrayLiteralExpression(list)) return;
    for (const e of list.elements) for (const n of p.strings(e)) if (!n.startsWith("mcp__") && /^[A-Z]\w+$/.test(n)) add({ kind: "tool", name: n, label: n, entry: null, parent, at: e });
  }

  // --- Model calls. A call in a loop that handles tools is an agent; otherwise a single model step.
  const modelNodes = new Set<ts.Node>();
  const wrappers: Array<{ type: string; method: string }> = [];
  const direct: ts.CallExpression[] = [];
  for (const c of calls) {
    if (!ts.isCallExpression(c)) continue;
    const file = c.getSourceFile().fileName;
    const fn = calleeName(c);
    const sdk = ts.isPropertyAccessExpression(c.expression) && SDK_CALL.test(c.expression.getText().replace(/\s+/g, "").replace(/\?/g, ""));
    const named = ts.isIdentifier(c.expression) && ((AI_SDK.has(fn) && p.importedFrom(file, fn) === "ai") || (fn === "query" && /claude-(agent-sdk|code)/.test(p.importedFrom(file, fn) ?? "")));
    if (!sdk && !named && !matchesCall(c, cfg.detect?.modelCalls)) continue;
    const w = wrapperOf(c, p.declOf(c));
    if (w) wrappers.push(w);
    else direct.push(c);
  }
  // A model function declared under a named type (`const generateJson: AskJson = …`) and passed around as `ask`.
  const typed = new Set<string>();
  for (const c of direct) {
    const n = p.declOf(c)?.node;
    if (n && ts.isVariableDeclaration(n) && n.type && ts.isTypeReferenceNode(n.type) && isCallable(n)) typed.add(n.type.getText());
  }
  const mentions = (c: ts.Node, type: string) => new RegExp(`\\b${type}\\b`).test(c.getSourceFile().text);
  for (const c of calls) {
    if (!ts.isCallExpression(c)) continue;
    const fn = lastName(c.expression) ?? "";
    if (fn.length >= 3 && [...typed].some((t) => t.toLowerCase().startsWith(fn.toLowerCase()) && mentions(c, t))) direct.push(c);
  }
  // `x.driver.create(…)` where some function returns a ResponsesDriver whose create() calls the SDK.
  for (const c of calls) {
    if (!ts.isCallExpression(c) || !ts.isPropertyAccessExpression(c.expression)) continue;
    const recv = lastName(c.expression.expression)?.toLowerCase() ?? "";
    const method = c.expression.name.text;
    if (recv.length >= 3 && wrappers.some((w) => w.method === method && w.type.toLowerCase().endsWith(recv) && (mentions(c, w.type) || recv === w.type.toLowerCase() || /provider|driver|client|model|llm/.test(recv)))) direct.push(c);
  }
  const byDecl = new Map<ts.Node, ts.CallExpression[]>();
  const unitOf = (n: ts.Node): ts.Node => {
    // The innermost piece of code that is already a part (a tool body, a stage), else the declaration.
    let best: ts.Node | null = null;
    for (const f of found) if (f.entry && f.kind !== "job" && inside(n, f.entry) && (!best || inside(f.entry, best))) best = f.entry;
    return best ?? p.declOf(n)?.node ?? topStatement(n);
  };
  const allDecls = [...p.files.values()].flatMap((f) => [...f.decls.values()]);
  for (const c of direct) {
    const u = unitOf(c);
    byDecl.set(u, [...(byDecl.get(u) ?? []), c]);
  }
  // A private helper with one caller is that caller's model call, unless the caller has several such helpers.
  const lifts = new Map<ts.Node, ts.Node[]>();
  for (const [u, cs] of byDecl) {
    const d = p.declOf(u);
    if (d?.node !== u || !isCallable(u) || isExported(u) || cs.some((c) => isLoop(c, u))) continue;
    const callers = [...p.files.get(d.file)!.decls.values()].filter((x) => x.node !== u && p.refs(x.node).some((r) => r.decl.node === u));
    if (callers.length === 1 && isCallable(callers[0].node) && !byDecl.has(callers[0].node)) lifts.set(callers[0].node, [...(lifts.get(callers[0].node) ?? []), u]);
  }
  for (const [caller, us] of lifts) {
    if (us.length !== 1) continue;
    byDecl.set(caller, byDecl.get(us[0])!);
    byDecl.delete(us[0]);
  }
  // A function around one model call that several files share is plumbing: its callers are the steps.
  for (const [u, cs] of [...byDecl]) {
    const d = p.declOf(u);
    if (!d || d.node !== u || cs.some((c) => isLoop(c, u))) continue;
    const users = allDecls.filter((x) => x.node !== u && x.file !== d.file && p.refs(x.node).some((r) => r.decl.node === u));
    if (new Set(users.map((x) => x.file)).size < 3) continue;
    byDecl.delete(u);
    for (const x of users) if (!byDecl.has(x.node)) byDecl.set(x.node, p.refs(x.node).filter((r) => r.decl.node === u).flatMap((r) => callAround(r.at)));
  }
  for (const [u, cs] of byDecl) {
    if (!cs.length) continue;
    const own = found.find((f) => f.entry === u);
    const c = cs.find((x) => isLoop(x, u)) ?? cs[0];
    const opts = [...c.arguments].map(unwrap).find((a) => ts.isObjectLiteralExpression(a)) as ts.ObjectLiteralExpression | undefined;
    const claude = calleeName(c) === "query";
    const agent = isLoop(c, u) || claude || (AI_SDK.has(calleeName(c)) && !!opts && hasProp(opts, "tools"));
    modelNodes.add(u);
    // A stage or tool whose own body calls the model is already on the map.
    if (own || (!agent && stageOwner.has(u))) continue;
    const name = tellingName(p.declOf(u)?.name ?? "index", c.getSourceFile().fileName);
    const f = add({ kind: agent ? "agent" : "model", name, label: humanise(name), entry: u, at: c });
    if (claude) walk(u, (n) => void (ts.isObjectLiteralExpression(n) && !subagents.some((s) => inside(n, s.entry!)) && (builtins(n, "allowedTools", f))));
  }

  // --- People: a status that says the work is waiting for one
  const humans = new Map<string, Found>();
  for (const o of objects) {
    if (/x$/.test(o.getSourceFile().fileName)) continue;
    for (const v of p.strings(prop(o, "status")).filter((s) => HUMAN_STATUS.test(s))) {
      if (!humans.has(v)) humans.set(v, add({ kind: "human", name: v, label: humanise(v), entry: null, at: prop(o, "status")!.parent }));
      sites.push({ node: o, kind: "hands-off", to: () => [humans.get(v)!] });
    }
  }
  for (const c of calls) {
    if (calleeName(c) !== "interrupt" || !/langgraph/.test(p.importedFrom(c.getSourceFile().fileName, "interrupt") ?? "")) continue;
    const f = add({ kind: "human", name: `${p.declOf(c)?.name ?? "graph"}-input`, label: "Waits for a person", entry: null, at: c });
    sites.push({ node: c, kind: "waits-on", to: () => [f] });
  }

  for (const c of calls) if (/^(sqlite|pg|mysql)Table$/.test(calleeName(c))) for (const n of p.strings(c.arguments?.[0])) hint("table", n, c);

  // --- Follow references from each part to the others
  const skip = new Set<ts.Node>(registries);
  for (const f of found) if (f.entry) skip.add(f.entry);
  for (const ds of injected.values()) for (const d of ds) skip.add(d.node);

  /** What one piece of code refers to, leaving out nested code that belongs to another part. */
  const outCache = new Map<ts.Node, Array<{ node: ts.Node; at: ts.Node }>>();
  const outgoing = (unit: ts.Node): Array<{ node: ts.Node; at: ts.Node }> => {
    const hit = outCache.get(unit);
    if (hit) return hit;
    const out: Array<{ node: ts.Node; at: ts.Node }> = [];
    outCache.set(unit, out);
    walk(unit, (n) => {
      if (n !== unit && skip.has(n)) {
        out.push({ node: n, at: n });
        return false;
      }
      if (ts.isPropertyAccessExpression(n) && ts.isCallExpression(n.parent) && n.parent.expression === n && /deps|services|container/i.test(n.expression.getText())) {
        const options = injected.get(n.name.text) ?? [];
        const local = options.filter((d) => d.file === n.getSourceFile().fileName);
        const pick = local.length === 1 ? local : options.length === 1 ? options : [];
        for (const d of pick) out.push({ node: d.node, at: n });
      }
    });
    const nested = (n: ts.Node) => {
      for (; n && n !== unit; n = n.parent) if (skip.has(n)) return true;
      return false;
    };
    for (const r of p.refs(unit)) if (!nested(r.at)) out.push({ node: r.decl.node, at: r.at });
    return out;
  };
  const entryOf = new Map<ts.Node, Found>();
  for (const f of found) if (f.entry) entryOf.set(f.entry, f);

  // Plain functions that run two or more parts are the hand-written orchestration itself.
  for (let round = 0; round < 3; round++) {
    let grew = false;
    for (const { decls, sf } of p.files.values()) {
      if (/x$/.test(sf.fileName)) continue;
      for (const d of decls.values()) {
        if (entryOf.has(d.node) || skip.has(d.node) || !isCallable(d.node)) continue;
        const hits = new Set(outgoing(d.node).map((o) => entryOf.get(o.node)).filter((f) => f && (f.kind === "agent" || f.kind === "model" || (f.kind === "stage" && f.entry && p.declOf(f.entry)?.node === f.entry))));
        if (hits.size < 2) continue;
        const f = add({ kind: "stage", name: d.name, label: humanise(d.name), entry: d.node, at: d.node });
        entryOf.set(d.node, f);
        skip.add(d.node);
        grew = true;
      }
    }
    if (!grew) break;
  }

  const links: Array<{ from: Found; to: Found; kind: LinkKind; at: Anchor; label?: string }> = graphLinks.map((l) => ({ from: l.from, to: l.to, kind: "hands-off", at: p.anchor(l.at), label: l.label }));
  const sitesIn = new Map<ts.Node, Site[]>();
  for (const s of sites) {
    let unit: ts.Node = s.node;
    while (unit.parent && !ts.isSourceFile(unit.parent) && !skip.has(unit) && p.declOf(unit)?.node !== unit) unit = unit.parent;
    sitesIn.set(unit, [...(sitesIn.get(unit) ?? []), s]);
  }
  const holders = new Map<Found, Set<Found>>();
  const stageHolders = new Map<Found, Set<Found>>();
  const has = (f: Found, a: Found | undefined): boolean => !!a && (f === a || has(f, a.parent));
  for (const from of found) {
    if (!from.entry) continue;
    const seen = new Set<ts.Node>([from.entry]);
    const queue: Array<{ unit: ts.Node; first: ts.Node | null }> = [{ unit: from.entry, first: null }];
    while (queue.length) {
      const { unit, first } = queue.shift()!;
      for (const s of sitesIn.get(unit) ?? []) {
        for (const to of s.to()) if (to !== from) links.push({ from, to, kind: s.kind, at: p.anchor(s.node) });
      }
      for (const o of outgoing(unit)) {
        if (seen.has(o.node) || registries.has(o.node)) continue;
        seen.add(o.node);
        const at = first ?? o.at;
        const owner = stageOwner.get(o.node);
        if (from.kind === "stage" && owner && owner !== from) {
          links.push({ from, to: owner, kind: "hands-off", at: p.anchor(at) });
          continue;
        }
        const hit = entryOf.get(o.node);
        if (!hit) queue.push({ unit: o.node, first: at });
        else if (hit.kind === "tool") {
          const by = from.kind === "agent" || from.kind === "model" ? holders : from.kind === "stage" ? stageHolders : null;
          by?.set(hit, (by.get(hit) ?? new Set()).add(from));
        } else if (from.kind === "job" && hit.kind === "stage" && hit.entry !== p.declOf(hit.entry!)?.node && !hit.parent) hit.parent = from;
        else if (hit.kind !== "job") {
          // From outside, a graph is one thing.
          const to = hit.parent?.kind === "group" && !has(hit.parent, from) ? hit.parent : hit;
          links.push({ from, to, kind: "calls", at: p.anchor(at) });
        }
      }
    }
  }
  for (const [tool, by] of holders) {
    if (tool.parent) continue;
    if (by.size === 1) tool.parent = [...by][0];
    else for (const from of by) links.push({ from, to: tool, kind: "calls", at: tool.anchor });
  }

  for (const [tool, by] of stageHolders) if (!tool.parent && !holders.has(tool)) for (const from of by) links.push({ from, to: tool, kind: "calls", at: tool.anchor });

  // A job whose own stage calls something need not repeat the link.
  const within = (f: Found | undefined, a: Found): boolean => !!f && (f === a || within(f.parent, a));
  const own = links.filter((l) => !links.some((m) => m !== l && m.to === l.to && m.from !== l.from && within(m.from, l.from)));

  // An agent or model call that one step alone uses sits inside that step.
  const nested = new Set<(typeof own)[number]>();
  for (const f of found) {
    if (f.parent || (f.kind !== "agent" && f.kind !== "model")) continue;
    const into = own.filter((l) => l.to === f);
    const from = into[0]?.from;
    if (into.length !== 1 || into[0].kind !== "calls" || (from.kind !== "job" && from.kind !== "stage") || within(from, f)) continue;
    f.parent = from;
    nested.add(into[0]);
  }

  return finish(found, own.filter((l) => !nested.has(l)), hints, p.files.size);
}

function finish(found: Found[], links: Array<{ from: Found; to: Found; kind: LinkKind; at: Anchor; label?: string }>, hints: Hint[], files: number): Detected {
  // Short ids where they are unique; otherwise a job, agent or stage keeps the short one and the rest say where they are.
  const RANK: PartKind[] = ["job", "agent", "group", "stage", "tool", "human", "model"];
  const claims = new Map<string, Found[]>();
  for (const f of found) claims.set(slug(f.name), [...(claims.get(slug(f.name)) ?? []), f]);
  const keeps = (f: Found) => {
    const all = claims.get(slug(f.name))!;
    const best = RANK.find((k) => all.some((x) => x.kind === k));
    return all.length === 1 || (f.kind === best && all.filter((x) => x.kind === best).length === 1);
  };
  const ids = new Map<Found, string>();
  const used = new Set<string>();
  const idOf = (f: Found): string => {
    if (ids.has(f)) return ids.get(f)!;
    let id = slug(f.name);
    if (!keeps(f) || used.has(id)) {
      const bits = f.anchor.file.replace(/\.\w+$/, "").split("/");
      const file = bits[bits.length - 1] === "index" && bits.length > 1 ? bits[bits.length - 2] : bits[bits.length - 1];
      id = f.parent ? `${idOf(f.parent)}.${id}` : f.kind === "group" ? `${id}-graph` : `${slug(file)}.${id}`;
    }
    for (let n = 2, base = id; used.has(id); n++) id = `${base}-${n}`;
    used.add(id);
    ids.set(f, id);
    return id;
  };
  for (const f of found) if (keeps(f)) idOf(f);
  const parts: Part[] = found.map((f) => ({
    id: idOf(f),
    kind: f.kind,
    label: f.label,
    ...(f.parent ? { parent: idOf(f.parent) } : {}),
    source: f.anchor,
    ...([...f.names].some((n) => n !== idOf(f)) ? { names: [...f.names].filter((n) => n !== idOf(f)) } : {}),
    origin: "detected",
  }));
  const out = new Map<string, Link>();
  for (const l of links) {
    const link: Link = { from: idOf(l.from), to: idOf(l.to), kind: l.kind, ...(l.label ? { label: l.label } : {}), source: l.at, origin: "detected" };
    if (!out.has(linkKey(link))) out.set(linkKey(link), link);
  }
  return { parts, links: [...out.values()], hints, files };
}

function equality(e: ts.Expression): { value: string; variable: string } | null {
  if (!ts.isBinaryExpression(e) || ![ts.SyntaxKind.EqualsEqualsEqualsToken, ts.SyntaxKind.EqualsEqualsToken].includes(e.operatorToken.kind)) return null;
  const variable = lastName(e.left);
  return variable && ts.isStringLiteralLike(e.right) ? { value: e.right.text, variable } : null;
}

function lastName(e: ts.Expression): string | null {
  const x = unwrap(e);
  return ts.isIdentifier(x) ? x.text : ts.isPropertyAccessExpression(x) ? x.name.text : null;
}

function matchesCall(c: ts.CallExpression, names: string[] | undefined): boolean {
  if (!names?.length) return false;
  const text = c.expression.getText().replace(/\s+/g, "");
  return names.some((n) => text === n || text.endsWith(`.${n}`));
}

/** In a loop within `unit`, in code that deals with tool calls. */
function isLoop(c: ts.Node, unit: ts.Node): boolean {
  for (let n: ts.Node = c; n && n !== unit.parent; n = n.parent) {
    if (ts.isForStatement(n) || ts.isForOfStatement(n) || ts.isWhileStatement(n) || ts.isDoStatement(n)) return /tool|function_?call/i.test(unit.getText());
  }
  return false;
}

/** The SDK call sits in a method of an object some function returns under a named type. */
function wrapperOf(c: ts.Node, d: Decl | null): { type: string; method: string } | null {
  const type = d && returnType(d.node);
  if (!type) return null;
  for (let n = c.parent; n && n !== d.node; n = n.parent) {
    const m = ts.isMethodDeclaration(n) ? n : isFn(n) && ts.isPropertyAssignment(n.parent) ? n.parent : null;
    if (m && ts.isObjectLiteralExpression(m.parent) && propName(m)) return { type, method: propName(m)! };
  }
  return null;
}

function returnType(n: ts.Node): string | null {
  const fn = isFn(n) ? n : ts.isVariableDeclaration(n) && n.initializer && isFn(unwrap(n.initializer)) ? (unwrap(n.initializer) as ts.ArrowFunction) : null;
  const t = fn?.type ?? (ts.isVariableDeclaration(n) ? n.type : undefined);
  return t && ts.isTypeReferenceNode(t) && ts.isIdentifier(t.typeName) ? t.typeName.text : null;
}

const isCallable = (n: ts.Node) => isFn(n) || (ts.isVariableDeclaration(n) && !!n.initializer && isFn(unwrap(n.initializer)));

function ownerName(c: ts.Node): string | null {
  const o = c.parent;
  return ts.isVariableDeclaration(o) && ts.isIdentifier(o.name) ? o.name.text : ts.isPropertyAssignment(o) ? propName(o) : null;
}

function topStatement(n: ts.Node): ts.Node {
  while (n.parent && !ts.isSourceFile(n.parent)) n = n.parent;
  return n;
}

function callAround(n: ts.Node): ts.CallExpression[] {
  for (let x = n.parent; x && !ts.isSourceFile(x); x = x.parent) if (ts.isCallExpression(x)) return [x];
  return [];
}

function isExported(n: ts.Node): boolean {
  const s = ts.isVariableDeclaration(n) ? n.parent.parent : n;
  return ts.canHaveModifiers(s) && !!ts.getModifiers(s)?.some((m) => m.kind === ts.SyntaxKind.ExportKeyword);
}

/** `x ?? { stage: "outline" }` says where to begin, not where to go next. */
function isDefault(n: ts.Node): boolean {
  for (let x = n; x.parent && !ts.isStatement(x); x = x.parent) {
    const b = x.parent;
    if (ts.isBinaryExpression(b) && b.right === x && [ts.SyntaxKind.QuestionQuestionToken, ts.SyntaxKind.BarBarToken].includes(b.operatorToken.kind)) return true;
  }
  return false;
}

/** The job type in a row written to a jobs, tasks or queue table. */
function rowOf(c: ts.CallExpression): ts.Expression | null {
  const fn = calleeName(c);
  if (fn !== "values" && fn !== "create") return null;
  const table = c.expression.getText().replace(/\s+/g, "");
  if (!(fn === "values" ? /insert\(\w*(jobs?|tasks?|queue)\)\.values$/i : /\.\w*(job|task|queue)s?\.create$/i).test(table)) return null;
  let o: ts.Expression | undefined = c.arguments[0] && unwrap(c.arguments[0]);
  if (o && fn === "create" && ts.isObjectLiteralExpression(o)) o = prop(o, "data") && unwrap(prop(o, "data")!);
  const type = o && ts.isObjectLiteralExpression(o) ? (prop(o, "type") ?? prop(o, "name") ?? prop(o, "kind")) : undefined;
  return type ? unwrap(type) : null;
}
