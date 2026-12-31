import { money, runState, span, travelled } from "./state.js";

const $ = (id) => document.getElementById(id);
/** Everything shown goes in as text, never as HTML: labels and events come from outside. */
function el(tag, props = {}, ...kids) {
  const n = document.createElement(tag);
  for (const [k, v] of Object.entries(props)) {
    if (v === undefined || v === null) continue;
    if (k.startsWith("on")) n.addEventListener(k.slice(2), v);
    else if (k === "class") n.className = v;
    else n.setAttribute(k, v);
  }
  n.append(...kids.filter((k) => k !== null && k !== undefined));
  return n;
}
const svg = (tag, props) => {
  const n = document.createElementNS("http://www.w3.org/2000/svg", tag);
  for (const [k, v] of Object.entries(props)) n.setAttribute(k, v);
  return n;
};
const get = async (url) => {
  const r = await fetch(url);
  const body = await r.json();
  if (!r.ok) throw new Error(body.error ?? r.statusText);
  return body;
};

let map = null;
let parts = new Map();
let layout = null;
const closed = new Set();
/** Kinds left out of the drawing. */
let hide = null;
/** Past this many parts, stores and services start hidden. */
const BIG = 30;
let follow = false;
const view = { x: 20, y: 20, k: 1 };
let selected = null;
const runs = new Map();
let run = null;
/** Events shown: up to here. null follows the latest. */
let until = null;
let playing = null;
let state = runState([], parts);

// --- The map

async function loadMap() {
  ({ map } = await get("/api/map"));
  parts = new Map(map.parts.map((p) => [p.id, p]));
  $("name").textContent = map.name;
  document.title = `${map.name} · orchmap`;
  const kinds = [...new Set(map.parts.map((p) => p.kind))];
  hide ??= new Set(map.parts.length > BIG ? ["store", "service"] : []);
  $("legend").replaceChildren(...kinds.map((k) => el("button", { class: k, "aria-pressed": String(!hide.has(k)), title: `Show or hide every ${k}`, onclick: (e) => {
    if (!hide.delete(k)) hide.add(k);
    e.currentTarget.setAttribute("aria-pressed", String(!hide.has(k)));
    relayout(true);
  } }, k)));
  if (selected && !parts.has(selected)) selected = null;
  await relayout(true);
}

async function relayout(fitAfter) {
  layout = await get(`/api/layout?closed=${encodeURIComponent([...closed].join(","))}&hide=${[...hide].join(",")}`);
  draw();
  if (fitAfter) fit();
}

const nodes = new Map();
function draw() {
  nodes.clear();
  const boxes = layout.boxes.map((b) => {
    const p = parts.get(b.id);
    const sub = el("span", { class: "sub" });
    const n = el("div", { class: "", style: `left:${b.x}px;top:${b.y}px;width:${b.w}px;height:${b.h}px` },
      el("button", { class: "head", title: p.label, onclick: () => select(b.id) }, el("span", { class: "title" }, p.label), sub),
      b.holds ? el("button", { class: "toggle", "aria-label": `${b.open ? "Close" : "Open"} ${p.label}`, onclick: () => toggle(b.id) }, b.open ? "–" : `+${b.holds}`) : null,
      b.chips.length ? el("div", { class: "chips", style: `grid-template-columns:repeat(${b.columns},minmax(0,1fr))` }, ...b.chips.map((c) => {
        const chip = el("button", { title: parts.get(c).summary ?? c, onclick: () => select(c) }, parts.get(c).label);
        nodes.set(c, { n: chip, base: `chip ${parts.get(c).origin}`, sub: null });
        return chip;
      })) : null);
    nodes.set(b.id, { n, base: `box ${p.kind} ${p.origin}${b.open ? " open" : ""}`, sub, kind: p.kind, box: b });
    return n;
  });
  $("boxes").replaceChildren(...boxes);
  const defs = svg("defs", {});
  for (const [id, color] of [["tip", "--wire"], ["tip-used", "--done"], ["tip-near", "--running"]]) {
    const m = svg("marker", { id, viewBox: "0 0 8 8", refX: 7, refY: 4, markerWidth: 8, markerHeight: 8, markerUnits: "userSpaceOnUse", orient: "auto" });
    m.append(svg("path", { d: "M0 0 L8 4 L0 8 z", style: `fill:var(${color});stroke:none` }));
    defs.append(m);
  }
  $("wires").replaceChildren(defs, ...layout.wires.flatMap((w) => {
    if (!w.points.length) return [];
    w.path = svg("path", { d: w.points.map(([x, y], i) => `${i ? "L" : "M"}${x} ${y}`).join(" ") });
    const out = [w.path];
    if (w.labels.length) {
      const i = Math.max(1, Math.ceil((w.points.length - 1) / 2));
      const t = svg("text", { x: (w.points[i - 1][0] + w.points[i][0]) / 2, y: (w.points[i - 1][1] + w.points[i][1]) / 2 - 5, "text-anchor": "middle" });
      t.textContent = w.labels.join(", ");
      out.push(t);
    }
    return out;
  }));
  paint();
}

/** Colours and counts only; the boxes stay where they are. */
function paint() {
  const now = until === null && run && !playing ? Date.now() : (state.end ?? 0);
  for (const [id, x] of nodes) {
    const s = state.parts.get(id);
    x.n.className = `${x.base}${s?.state ? ` is-${s.state}` : ""}${id === selected ? " selected" : ""}`;
    if (!x.sub) continue;
    const bits = [el("span", { class: "kind" }, x.kind)];
    if (s?.state) {
      const word = s.state === "running" || s.state === "waiting" ? (s.since ? `${s.state} ${span(Math.max(0, now - s.since))}` : s.state) : s.ms ? `${s.state} in ${span(s.ms)}` : s.state;
      bits.push(el("span", { class: `s-${s.state}` }, word));
      if (s.runs > 1) bits.push(el("span", {}, `×${s.runs}`));
      if (s.costUsd) bits.push(el("span", {}, money(s.costUsd)));
    }
    x.sub.replaceChildren(...bits);
  }
  for (const w of layout?.wires ?? []) {
    if (!w.path) continue;
    const near = selected && (w.from === selected || w.to === selected);
    const used = travelled(state, w.from, w.to);
    w.path.setAttribute("class", `${w.kinds.includes("hands-off") ? "hands-off" : w.kinds[0]}${used ? " used" : ""}${near ? " near" : ""}`);
    w.path.setAttribute("marker-end", `url(#tip${near ? "-near" : used ? "-used" : ""})`);
  }
}

function toggle(id) {
  if (!closed.delete(id)) closed.add(id);
  relayout();
}

// --- Moving around

function move() {
  const t = `translate(${view.x}px, ${view.y}px) scale(${view.k})`;
  $("boxes").style.transform = t;
  $("wires").style.transform = t;
  $("wires").classList.toggle("far", view.k < 0.65);
}
/** Bring the innermost parts at work to the middle, large enough to read. */
let followed = "";
function followActive() {
  if (!follow || !layout) return;
  const busy = layout.boxes.filter((b) => ["running", "waiting"].includes(state.parts.get(b.id)?.state));
  const inner = busy.filter((b) => !busy.some((o) => o.depth > b.depth && o.x >= b.x && o.y >= b.y && o.x < b.x + b.w && o.y < b.y + b.h));
  const key = inner.map((b) => b.id).join();
  if (!inner.length || key === followed) return;
  followed = key;
  const c = canvas.getBoundingClientRect();
  const [x0, y0] = [Math.min(...inner.map((b) => b.x)), Math.min(...inner.map((b) => b.y))];
  const [x1, y1] = [Math.max(...inner.map((b) => b.x + b.w)), Math.max(...inner.map((b) => b.y + b.h))];
  view.k = Math.min(1, Math.max(0.5, Math.min((c.width - 160) / (x1 - x0), (c.height - 160) / (y1 - y0))));
  view.x = c.width / 2 - ((x0 + x1) / 2) * view.k;
  view.y = c.height / 2 - ((y0 + y1) / 2) * view.k;
  for (const id of ["boxes", "wires"]) $(id).classList.add("gliding");
  move();
}
function setFollow(on) {
  follow = on;
  followed = "";
  $("follow").setAttribute("aria-pressed", String(on));
  if (on) followActive();
}
/** The person takes over. */
const letGo = () => {
  if (follow) setFollow(false);
  for (const id of ["boxes", "wires"]) $(id).classList.remove("gliding");
};
function fit() {
  const c = $("canvas").getBoundingClientRect();
  if (!layout?.width) return;
  view.k = Math.min(1.1, Math.max(0.12, Math.min((c.width - 40) / layout.width, (c.height - 70) / layout.height)));
  view.x = (c.width - layout.width * view.k) / 2;
  view.y = Math.max(16, (c.height - 40 - layout.height * view.k) / 2);
  move();
}
const canvas = $("canvas");
canvas.addEventListener("wheel", (e) => {
  e.preventDefault();
  letGo();
  if (e.ctrlKey || e.metaKey) {
    const r = canvas.getBoundingClientRect();
    const k = Math.min(2.5, Math.max(0.1, view.k * Math.exp(-e.deltaY * 0.008)));
    const [mx, my] = [e.clientX - r.left, e.clientY - r.top];
    view.x = mx - ((mx - view.x) * k) / view.k;
    view.y = my - ((my - view.y) * k) / view.k;
    view.k = k;
  } else {
    view.x -= e.deltaX;
    view.y -= e.deltaY;
  }
  move();
}, { passive: false });
let drag = null;
canvas.addEventListener("pointerdown", (e) => {
  if (e.target.closest("button, #unmapped")) return;
  letGo();
  drag = { x: e.clientX - view.x, y: e.clientY - view.y };
  canvas.setPointerCapture(e.pointerId);
  canvas.classList.add("dragging");
});
canvas.addEventListener("pointermove", (e) => {
  if (!drag) return;
  view.x = e.clientX - drag.x;
  view.y = e.clientY - drag.y;
  move();
});
for (const t of ["pointerup", "pointercancel"]) canvas.addEventListener(t, () => {
  drag = null;
  canvas.classList.remove("dragging");
});
$("fit").onclick = () => {
  letGo();
  fit();
};
$("follow").onclick = () => setFollow(!follow);
$("fold").onclick = () => {
  const holders = new Set(map.parts.filter((p) => p.parent && (p.kind !== "tool" || parts.get(p.parent).kind === "group")).map((p) => p.parent));
  const all = closed.size > 0;
  closed.clear();
  if (!all) for (const h of holders) closed.add(h);
  $("fold").textContent = all ? "Collapse all" : "Expand all";
  relayout(true);
};

// --- Details

function select(id) {
  selected = id;
  // Open whatever hides it.
  let hidden = false;
  for (let p = parts.get(parts.get(id)?.parent); p; p = parts.get(p.parent)) hidden = closed.delete(p.id) || hidden;
  if (hide.delete(parts.get(id).kind)) {
    hidden = true;
    for (const b of $("legend").children) if (b.textContent === parts.get(id).kind) b.setAttribute("aria-pressed", "true");
  }
  if (hidden) relayout();
  else paint();
  details(true);
}
const go = (id) => el("button", { class: "linkish", onclick: () => select(id) }, parts.get(id)?.label ?? id);

let shownFor = null;
let sourceBox = null;
function details(fresh) {
  const side = $("side");
  if (!selected) {
    const counts = map.parts.reduce((m, p) => m.set(p.kind, (m.get(p.kind) ?? 0) + 1), new Map());
    side.replaceChildren(
      el("h2", {}, map.name),
      el("p", {}, map.summary ?? "Select a part to see what it does, where it is in the code, and what it did in this run."),
      el("p", { class: "soft" }, [...counts].map(([k, n]) => `${n} ${k}${n === 1 ? "" : "s"}`).join(" · ")),
      map.parts.some((p) => p.origin === "proposed") ? el("p", { class: "soft" }, "Dashed boxes were proposed by a coding agent and not yet confirmed by a person.") : "",
    );
    return;
  }
  const p = parts.get(selected);
  if (fresh || shownFor !== selected) {
    shownFor = selected;
    sourceBox = el("div", {});
    if (p.source) showSource(p.id, sourceBox);
  }
  const openTurns = new Set([...side.querySelectorAll("details[open]")].map((d) => d.dataset.seq));
  const top = side.scrollTop;
  const s = state.parts.get(p.id);
  const line = (l, id) => el("li", {}, go(id), el("span", { class: "soft" }, ` ${l.kind}${l.label ? `, ${l.label}` : ""}${l.source ? ` · ${l.source.file}:${l.source.line}` : ""}`));
  const out = map.links.filter((l) => l.from === p.id);
  const into = map.links.filter((l) => l.to === p.id);
  const inside = map.parts.filter((x) => x.parent === p.id);
  const section = (title, items) => (items.length ? [el("h3", {}, title), el("ul", {}, ...items)] : []);
  side.replaceChildren(
    el("h2", {}, p.label),
    el("div", { class: "soft" }, `${p.kind} · ${p.origin}`, p.parent ? " · in " : "", p.parent ? go(p.parent) : ""),
    p.summary ? el("p", {}, p.summary) : "",
    s?.state ? el("p", { class: `s-${s.state}` }, [s.state, s.runs ? `ran ${s.runs}×` : "", s.failed ? `${s.failed} failed` : "", s.ms ? span(s.ms) : "", money(s.costUsd), s.tokens ? `${s.tokens.toLocaleString()} tokens` : ""].filter(Boolean).join(" · ")) : "",
    s?.error ? el("p", { class: "error" }, s.error) : "",
    ...turns(p.id, openTurns),
    ...section("Leads to", out.map((l) => line(l, l.to))),
    ...section("Reached from", into.map((l) => line(l, l.from))),
    ...section("Inside", inside.map((x) => el("li", {}, go(x.id)))),
    p.source ? el("h3", {}, "In the code") : "",
    sourceBox,
  );
  side.scrollTop = fresh ? 0 : top;
}

const MAX_TURNS = 200;
function turns(id, open) {
  const evs = shown().filter((e) => e.on === id);
  if (!evs.length) return [];
  const t0 = state.start;
  return [
    el("h3", {}, "In this run"),
    evs.length > MAX_TURNS ? el("p", { class: "soft" }, `The last ${MAX_TURNS} of ${evs.length}.`) : "",
    ...evs.slice(-MAX_TURNS).map((e) => {
      const head = [el("span", { class: "when" }, `+${span(e.at - t0)}`), el("span", { class: `s-${e.state}` }, e.state === "note" ? "" : `${e.state} `), [e.label, money(e.costUsd ?? 0), e.tokensOut ? `${e.tokensOut.toLocaleString()} tokens out` : ""].filter(Boolean).join(" · ")];
      const more = [e.error ? el("p", { class: "error" }, e.error) : null, e.data !== undefined ? el("pre", {}, typeof e.data === "string" ? e.data : JSON.stringify(e.data, null, 2)) : null].filter(Boolean);
      if (!more.length) return el("div", { class: "turn" }, ...head);
      const d = el("details", { class: "turn", "data-seq": e.seq }, el("summary", {}, ...head), ...more);
      if (open.has(String(e.seq))) d.open = true;
      return d;
    }),
  ];
}

async function showSource(id, into) {
  try {
    const s = await get(`/api/source?part=${encodeURIComponent(id)}`);
    const pre = el("pre", {}, ...s.lines.map((l, i) => el("span", { class: s.from + i === s.line && s.state !== "gone" ? "hit" : "" }, `${String(s.from + i).padStart(4)}  ${l}`)));
    into.replaceChildren(
      el("a", { href: `vscode://file${encodeURI(s.path)}:${s.line}`, title: "Open in VS Code" }, `${s.file}:${s.line}`),
      s.state === "gone" ? el("p", { class: "error" }, "This line is no longer in the file. Run orchmap scan.") : "",
      pre,
    );
  } catch (err) {
    into.replaceChildren(el("p", { class: "soft" }, err.message));
  }
}

// --- Runs

const shown = () => {
  const evs = runs.get(run) ?? [];
  return until === null ? evs : evs.slice(0, until);
};

function refresh() {
  const evs = runs.get(run) ?? [];
  state = runState(shown(), parts);
  $("player").hidden = !evs.length;
  $("run-field").hidden = !runs.size;
  $("scrub").max = evs.length;
  $("scrub").value = until ?? evs.length;
  $("live").setAttribute("aria-pressed", String(until === null));
  $("clock").textContent = evs.length ? `${until ?? evs.length} of ${evs.length} events · ${span((state.end ?? 0) - (state.start ?? 0))}` : "";
  $("totals").textContent = [money(state.costUsd), state.tokens ? `${state.tokens.toLocaleString()} tokens` : ""].filter(Boolean).join(" · ");
  const un = [...state.unmapped];
  $("unmapped").hidden = !un.length;
  if (un.length) $("unmapped").replaceChildren(el("strong", {}, `${un.length} not on the map`), el("ul", {}, ...un.map(([n, u]) => el("li", {}, `${n} ×${u.count}`, el("div", { class: "soft" }, u.why ?? "")))));
  paint();
  followActive();
  details(false);
}

function pickRun(id) {
  run = id;
  until = null;
  stop();
  refresh();
}

function runList() {
  $("run").replaceChildren(...[...runs.keys()].reverse().map((r) => {
    const o = el("option", { value: r }, r);
    o.selected = r === run;
    return o;
  }));
}
$("run").onchange = (e) => pickRun(e.target.value);
$("scrub").oninput = (e) => {
  stop();
  const n = Number(e.target.value);
  until = n >= (runs.get(run)?.length ?? 0) ? null : n;
  refresh();
};
$("live").onclick = () => {
  stop();
  until = null;
  refresh();
};
$("play").onclick = () => {
  if (playing) return stop();
  const evs = runs.get(run) ?? [];
  if (until === null) until = 0;
  $("play").textContent = "Pause";
  // Real order; long waits shortened so a two-hour run can be watched.
  const tick = () => {
    until = (until ?? 0) + 1;
    if (until >= evs.length) {
      until = null;
      stop();
      return refresh();
    }
    refresh();
    playing = setTimeout(tick, Math.min(700, Math.max(60, (evs[until].at - evs[until - 1].at) / 4)));
  };
  playing = setTimeout(tick, 100);
};
function stop() {
  clearTimeout(playing);
  playing = null;
  $("play").textContent = "Play";
}

let queued = false;
function onEvents(evs, replace) {
  if (replace) runs.clear();
  for (const e of evs) {
    if (!runs.has(e.run)) {
      runs.set(e.run, []);
      // Follow a new run, unless someone is looking at a moment in an old one.
      if (until === null) run = e.run;
    }
    runs.get(e.run).push(e);
  }
  if (!runs.has(run)) run = [...runs.keys()].at(-1) ?? null;
  runList();
  if (queued) return;
  queued = true;
  requestAnimationFrame(() => {
    queued = false;
    refresh();
  });
}

setInterval(() => until === null && [...state.parts.values()].some((s) => s.openCount) && paint(), 1000);

await loadMap();
let first = true;
const stream = new EventSource("/stream");
stream.addEventListener("open", () => (first = true));
stream.addEventListener("events", (e) => {
  onEvents(JSON.parse(e.data), first);
  first = false;
});
stream.addEventListener("map", async () => {
  await loadMap();
  stream.close();
  location.reload();
});
details(true);
