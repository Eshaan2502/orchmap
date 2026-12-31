import { entries, find, insideOf, money, neighbour, overview, runState, span, trace, travelled, up } from "./state.js";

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
/** Past this many parts, a map opens closed up, without stores and services. */
const BIG = 30;
/** Below this size the page shows names only. */
const FAR = 0.62;
/** Parts lit by "everything before" or "everything after"; the rest fades. */
let lit = null;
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
  if (!hide) {
    const big = map.parts.length > BIG;
    // Tools shared by many agents sit outside them, and there can be more of those than of everything else.
    const free = map.parts.filter((p) => p.kind === "tool" && !p.parent).length;
    hide = new Set(big ? ["store", "service", ...(free > 15 ? ["tool"] : [])] : []);
    if (big) for (const h of holders()) closed.add(h);
  }
  const number = (k) => map.parts.filter((p) => p.kind === k).length;
  $("legend").replaceChildren(...kinds.map((k) => el("button", { class: k, "aria-pressed": String(!hide.has(k)), title: `Show or hide every ${k}`, "data-kind": k, onclick: (e) => {
    if (!hide.delete(k)) hide.add(k);
    e.currentTarget.setAttribute("aria-pressed", String(!hide.has(k)));
    relayout(true);
  } }, `${k} ${number(k)}`)));
  $("blank").hidden = map.parts.length > 0;
  if (!map.parts.length) $("blank").replaceChildren(
    el("h2", {}, "No agents, jobs or stages found yet"),
    el("p", {}, "The rules only know common libraries and shapes. To have Claude Code read the code instead, run this in the project:"),
    el("pre", {}, "orchmap scan --agent"),
    el("p", { class: "soft" }, "If your code calls models through its own wrapper, name that function in orchmap.json under detect.modelCalls and scan again."),
  );
  for (const id of ["fold", "finder", "zoom"]) $(id).hidden = !map.parts.length;
  if (selected && !parts.has(selected)) selected = null;
  await relayout(true);
}

async function relayout(fitAfter, keep) {
  const was = keep && layout.boxes.find((b) => b.id === keep);
  $("fold").textContent = closed.size ? "Open all" : "Close all";
  layout = await get(`/api/layout?closed=${encodeURIComponent([...closed].join(","))}&hide=${[...hide].join(",")}`);
  draw();
  const is = was && layout.boxes.find((b) => b.id === keep);
  if (is) {
    // The box just opened or closed stays under the pointer.
    view.x += (was.x - is.x) * view.k;
    view.y += (was.y - is.y) * view.k;
    move();
  } else if (fitAfter) fit();
}
const holders = () => new Set(map.parts.filter((p) => p.parent && (p.kind !== "tool" || parts.get(p.parent)?.kind === "group")).map((p) => p.parent));

const nodes = new Map();
function draw() {
  nodes.clear();
  const boxes = layout.boxes.map((b) => {
    const p = parts.get(b.id);
    const sub = el("span", { class: "sub" });
    const n = el("div", { class: "", style: `left:${b.x}px;top:${b.y}px;width:${b.w}px;height:${b.h}px` },
      el("button", { class: "head", title: p.label, tabindex: -1, "data-id": b.id, onclick: () => select(b.id) }, el("span", { class: "title" }, p.label), sub),
      b.holds ? el("button", { class: "toggle", tabindex: -1, "aria-label": `${b.open ? "Close" : "Open"} ${p.label}`, onclick: () => toggle(b.id) }, b.open ? "–" : `+${b.holds}`) : null,
      b.chips.length ? el("div", { class: "chips", style: `grid-template-columns:repeat(${b.columns},minmax(0,1fr))` }, ...b.chips.map((c) => {
        const chip = el("button", { title: parts.get(c).summary ?? c, tabindex: -1, "data-id": c, onclick: () => select(c) }, parts.get(c).label);
        nodes.set(c, { n: chip, base: `chip ${parts.get(c).origin}`, sub: null });
        return chip;
      })) : null);
    nodes.set(b.id, { n, base: `box ${p.kind} ${p.origin}${b.open ? " open" : ""}`, sub, kind: p.kind, box: b });
    return n;
  });
  if (layout.loose) boxes.push(el("div", { class: "loose", style: `left:${layout.loose.x}px;top:${layout.loose.y}px` }, `${layout.loose.count} not linked to anything shown here`));
  const had = $("boxes").contains(document.activeElement) ? document.activeElement.dataset.id : null;
  $("boxes").replaceChildren(...boxes);
  if (had) headOf(had)?.focus({ preventScroll: true });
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

const headOf = (id) => $("boxes").querySelector(`[data-id="${CSS.escape(id)}"]`);
/** The box a part is drawn as: itself, or the closed one it is in. */
const boxOf = (id) => [id, ...up(parts, id)].map((x) => layout.boxes.find((b) => b.id === x)).find(Boolean);

/** Where the keyboard starts: something that starts the system, not a part off on its own. */
const firstBox = () => entries(map).map(boxOf).find(Boolean) ?? layout?.boxes[0];

/** Colours and counts only; the boxes stay where they are. */
function paint() {
  const now = until === null && run && !playing ? Date.now() : (state.end ?? 0);
  // One stop for Tab: the chosen part, or the first. Arrows go on from there.
  const stop = (selected && nodes.has(selected) ? selected : layout && firstBox()?.id) ?? null;
  for (const [id, x] of nodes) {
    const s = state.parts.get(id);
    const hidden = x.box?.holds && !x.box.open ? insideOf(state, parts, id) : null;
    const word = hidden?.state === "failed" ? "failed" : s?.state;
    x.n.className = `${x.base}${word ? ` is-${word}` : ""}${id === selected ? " selected" : ""}${lit && !lit.has(id) ? " dim" : ""}`;
    const button = x.sub ? x.n.firstChild : x.n;
    button.tabIndex = id === stop ? 0 : -1;
    button.setAttribute("aria-label", `${parts.get(id).label}, ${parts.get(id).kind}${s?.state ? `, ${s.state}` : ""}${hidden ? `, ${parts.get(hidden.id).label} inside ${hidden.state}` : ""}`);
    if (!x.sub) continue;
    const bits = [el("span", { class: "kind" }, x.kind)];
    if (s?.state) {
      if (hidden) bits.push(el("span", { class: `s-${hidden.state}` }, `${parts.get(hidden.id).label} ${hidden.state}`));
      const word = s.state === "running" || s.state === "waiting" ? (s.since ? `${s.state} ${span(Math.max(0, now - s.since))}` : s.state) : s.ms ? `${s.state} in ${span(s.ms)}` : s.state;
      if (!hidden) bits.push(el("span", { class: `s-${s.state}` }, word));
      if (s.runs > 1) bits.push(el("span", {}, `×${s.runs}`));
      if (s.costUsd) bits.push(el("span", {}, money(s.costUsd)));
    }
    x.sub.replaceChildren(...bits);
  }
  for (const w of layout?.wires ?? []) {
    if (!w.path) continue;
    const near = selected && (w.from === selected || w.to === selected);
    const used = travelled(state, w.from, w.to);
    w.path.setAttribute("class", `${w.kinds.includes("hands-off") ? "hands-off" : w.kinds[0]}${used ? " used" : ""}${near ? " near" : ""}${lit && !(lit.has(w.from) && lit.has(w.to)) ? " dim" : ""}`);
    w.path.setAttribute("marker-end", `url(#tip${near ? "-near" : used ? "-used" : ""})`);
  }
}

function toggle(id) {
  if (!closed.delete(id)) closed.add(id);
  relayout(false, id);
}

// --- Moving around

function move() {
  const t = `translate(${view.x}px, ${view.y}px) scale(${view.k})`;
  $("boxes").style.transform = t;
  $("wires").style.transform = t;
  $("wires").classList.toggle("far", view.k < FAR);
  $("boxes").classList.toggle("far", view.k < FAR);
  $("boxes").style.setProperty("--title", `${view.k < FAR ? Math.min(22, Math.max(14, 11 / view.k)) : 14}px`);
}
const glide = () => ["boxes", "wires"].forEach((id) => $(id).classList.add("gliding"));
/** Bring a part to the middle at a size that can be read, unless it already is. */
function show(id) {
  const b = boxOf(id);
  if (!b) return;
  const c = canvas.getBoundingClientRect();
  const [l, t] = [view.x + b.x * view.k, view.y + b.y * view.k];
  if (view.k >= FAR && l > 0 && t > 0 && l + Math.min(b.w * view.k, 200) < c.width && t + 60 < c.height - 40) return;
  if (follow) setFollow(false);
  glide();
  view.k = Math.max(view.k, 0.85);
  const [w, h] = [b.w * view.k, b.h * view.k];
  view.x = (w < c.width - 60 ? (c.width - w) / 2 : 30) - b.x * view.k;
  view.y = (h < c.height - 60 ? (c.height - h) / 2 : 30) - b.y * view.k;
  move();
}
function zoom(by, mx, my) {
  const r = canvas.getBoundingClientRect();
  const k = Math.min(2.5, Math.max(0.1, view.k * by));
  mx ??= r.width / 2;
  my ??= r.height / 2;
  view.x = mx - ((mx - view.x) * k) / view.k;
  view.y = my - ((my - view.y) * k) / view.k;
  view.k = k;
  move();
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
  glide();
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
    zoom(Math.exp(-e.deltaY * 0.008), e.clientX - r.left, e.clientY - r.top);
  } else {
    view.x -= e.deltaX;
    view.y -= e.deltaY;
  }
  move();
}, { passive: false });
let drag = null;
canvas.addEventListener("pointerdown", (e) => {
  if (e.target.closest("button, #unmapped, #blank")) return;
  letGo();
  drag = { x: e.clientX - view.x, y: e.clientY - view.y, from: [e.clientX, e.clientY] };
  canvas.setPointerCapture(e.pointerId);
  canvas.classList.add("dragging");
});
canvas.addEventListener("pointermove", (e) => {
  if (!drag) return;
  view.x = e.clientX - drag.x;
  view.y = e.clientY - drag.y;
  move();
});
for (const t of ["pointerup", "pointercancel"]) canvas.addEventListener(t, (e) => {
  // A click on nothing, not the end of a drag, lets go of the choice.
  if (t === "pointerup" && drag && Math.hypot(e.clientX - drag.from[0], e.clientY - drag.from[1]) < 4) select(null);
  drag = null;
  canvas.classList.remove("dragging");
});
const whole = () => {
  letGo();
  fit();
};
$("fit").onclick = whole;
$("in").onclick = () => (letGo(), zoom(1.3));
$("out").onclick = () => (letGo(), zoom(1 / 1.3));
$("follow").onclick = () => setFollow(!follow);
$("fold").onclick = () => {
  const all = closed.size > 0;
  closed.clear();
  if (!all) for (const h of holders()) closed.add(h);
  relayout(true);
};

// --- Details

/** Choose a part, or nothing. `bring` moves the map to it, for choices made anywhere but on the map. */
async function select(id, { bring = false, keep = false } = {}) {
  if (id === selected && !lit) return bring && id && show(id);
  selected = id;
  lit = null;
  tracing = null;
  if (keep !== true) remember(keep === "replace");
  let hidden = false;
  if (id) {
    // Open whatever hides it.
    for (const p of up(parts, id)) hidden = closed.delete(p) || hidden;
    if (hide.delete(parts.get(id).kind)) {
      hidden = true;
      $("legend").querySelector(`[data-kind="${parts.get(id).kind}"]`).setAttribute("aria-pressed", "true");
    }
  }
  paint();
  details(true);
  if (hidden) await relayout();
  if (id && selected === id && (bring || hidden)) show(id);
}

/** The address says what is on screen, so it can be sent to someone, and Back works. */
function remember(replace) {
  const q = new URLSearchParams();
  if (selected) q.set("part", selected);
  if (run && run !== [...runs.keys()].at(-1)) q.set("run", run);
  const to = q.size ? `#${q}` : location.pathname;
  if (to !== (location.hash || location.pathname)) history[replace ? "replaceState" : "pushState"](null, "", to);
}
function recall() {
  const q = new URLSearchParams(location.hash.slice(1));
  const r = q.get("run") ?? [...runs.keys()].at(-1);
  if (r && r !== run && runs.has(r)) pickRun(r, true);
  const p = q.get("part");
  select(parts.has(p) ? p : null, { bring: true, keep: true });
}
addEventListener("popstate", recall);

/** A part by name; two with one name are told apart by kind. */
const go = (id) => el("span", { class: parts.get(id)?.kind }, el("button", { class: "linkish", onclick: () => select(id, { bring: true }) }, parts.get(id)?.label ?? id), el("span", { class: "kind" }, parts.get(id)?.kind));

let tracing = null;
function follows(dir) {
  if (tracing === dir) lit = tracing = null;
  else {
    tracing = dir;
    lit = new Set([selected, ...trace(map, selected, dir).flat()]);
    for (const id of [...lit]) for (const p of up(parts, id)) lit.add(p);
  }
  paint();
  details(false);
}

const MADE = { detected: "found in the code by rules", proposed: "proposed by a coding agent, not confirmed yet", confirmed: "confirmed by a person" };

/** The run at a glance, and where to start on a map nobody has explained. */
function summary() {
  const o = overview(state, parts);
  const row = (id, small, much, share) => el("button", { class: `row ${parts.get(id).kind}`, onclick: () => select(id, { bring: true }) },
    much ? el("span", { class: "much" }, much) : null, el("b", {}, parts.get(id).label), el("span", { class: "kind" }, parts.get(id).kind),
    small ? el("small", { class: small[1] }, small[0]) : null, share ? el("span", { class: "bar", style: `width:${Math.max(1, share * 100)}%` }) : null);
  const block = (title, rows) => (rows.length ? [el("h3", {}, title), ...rows] : []);
  const now = until === null && !playing ? Date.now() : state.end;
  const going = (s, word) => row(s.id, [[`${word} ${span(Math.max(0, now - s.since))}`, s.said].filter(Boolean).join(" · "), `s-${s.state}`]);
  const top = o.paid.length ? o.paid.slice(0, 5).map((s) => row(s.id, null, money(s.ownCost), s.ownCost / o.paid[0].ownCost)) : o.timed.slice(0, 5).map((s) => row(s.id, null, span(s.ms), s.ms / o.timed[0].ms));
  const from = entries(map);
  const out = [el("h2", {}, map.name)];
  if (runs.size) {
    out.push(
      ...(o.failed.length + o.running.length + o.waiting.length ? [] : [el("p", { class: "s-done" }, state.end ? "Nothing failed, and nothing is still running." : "Nothing has happened yet.")]),
      ...block("Failed", o.failed.map((s) => row(s.id, [s.state === "failed" ? s.error : `${s.error} (${s.state === "done" ? "then worked" : `now ${s.state}`})`, "error"]))),
      ...block("Running now", o.running.map((s) => going(s, "for"))),
      ...block("Waiting", o.waiting.map((s) => going(s, "for"))),
      ...block(o.paid.length ? "Where the money went" : "Where the time went", top),
    );
  }
  const counts = map.parts.reduce((m, p) => m.set(p.kind, (m.get(p.kind) ?? 0) + 1), new Map());
  if (map.parts.length) out.push(
    el("h3", {}, "How it is built"),
    map.summary ? el("p", {}, map.summary) : "",
    el("p", { class: "soft" }, [...counts].map(([k, n]) => `${n} ${k}${n === 1 ? "" : "s"}`).join(" · ")),
    ...block("Where it starts", from.slice(0, 8).map((id) => row(id, parts.get(id).summary ? [parts.get(id).summary, "soft"] : null))),
    map.parts.some((p) => p.origin === "proposed") ? el("p", { class: "soft" }, "Dashed boxes were proposed by a coding agent and not yet confirmed by a person.") : "",
  );
  if (!runs.size && map.parts.length) out.push(
    el("h3", {}, "See it run"),
    el("p", {}, "No runs yet. Start your system with this set, and each run shows up here as it happens:"),
    el("pre", {}, `ORCHMAP_URL=${location.origin}`),
    el("p", { class: "soft" }, "The README shows how to report steps, or to send OpenTelemetry instead."),
  );
  if (map.parts.length) out.push(el("h3", {}, "Keys"), el("p", { class: "soft keys" }, ...[["/", "find"], ["arrows", "move"], ["+", ""], ["–", "zoom"], ["F", "fit"], ["Esc", "back here"], ["Space", "play"]].flatMap(([k, t]) => [el("kbd", {}, k), ` ${t}  `])));
  return out;
}

let shownFor = null;
let sourceBox = null;
function details(fresh) {
  const side = $("side");
  const top = side.scrollTop;
  // Redrawn as events come in: keep the keyboard where it was.
  const focused = side.contains(document.activeElement) ? [...side.querySelectorAll("button, summary, a")].indexOf(document.activeElement) : -1;
  const done = () => {
    side.scrollTop = fresh ? 0 : top;
    if (focused >= 0) (fresh ? side.querySelector("button") : side.querySelectorAll("button, summary, a")[focused])?.focus({ preventScroll: true });
  };
  if (!selected) {
    side.replaceChildren(...summary());
    return done();
  }
  const p = parts.get(selected);
  if (fresh || shownFor !== selected) {
    if (shownFor !== selected) allTurns = false;
    shownFor = selected;
    sourceBox = el("div", {});
    if (p.source) showSource(p.id, sourceBox);
  }
  const openTurns = new Set([...side.querySelectorAll("details[open]")].map((d) => d.dataset.seq));
  const s = state.parts.get(p.id);
  const line = (l, id) => el("li", {}, go(id), el("span", { class: "soft" }, ` ${l.kind}${l.label ? `, ${l.label}` : ""}${l.source ? ` · ${l.source.file.split("/").pop()}:${l.source.line}` : ""}`));
  const out = map.links.filter((l) => l.from === p.id);
  const into = map.links.filter((l) => l.to === p.id);
  const inside = map.parts.filter((x) => x.parent === p.id);
  const said = (id) => (state.parts.get(id)?.state ? el("span", { class: `s-${state.parts.get(id).state}` }, ` ${state.parts.get(id).state}`) : null);
  const section = (title, items, dir) => {
    const steps = dir ? trace(map, p.id, dir) : [];
    if (!items.length && !steps.length) return [];
    const more = steps.flat().length > items.length || (!items.length && steps.length);
    return [
      el("h3", {}, title, more ? el("button", { class: `linkish${tracing === dir ? " on" : ""}`, "aria-pressed": String(tracing === dir), onclick: () => follows(dir) }, tracing === dir ? "Show less" : dir === "from" ? "Everything before" : "Everything after") : null),
      tracing === dir && dir
        ? el("ol", { class: "steps" }, ...steps.map((ids) => el("li", {}, ...ids.flatMap((id, i) => [i ? ", " : "", go(id)]))))
        : items.length ? el("ul", {}, ...items) : el("p", { class: "soft" }, `Only through ${parts.get(p.parent)?.label ?? "what is inside it"}.`),
    ];
  };
  side.replaceChildren(
    el("button", { class: "linkish back", onclick: () => select(null) }, runs.size ? "← This run" : "← Overview"),
    el("h2", {}, p.label),
    el("div", { class: "soft" }, p.kind, p.parent ? " in " : "", p.parent ? go(p.parent) : ""),
    p.summary ? el("p", {}, p.summary) : "",
    s?.state ? el("p", { class: `s-${s.state}` }, [s.state, s.runs ? `ran ${s.runs}×` : "", s.failed ? `${s.failed} failed` : "", s.ms ? span(s.ms) : "", money(s.costUsd), s.tokens ? `${s.tokens.toLocaleString()} tokens` : ""].filter(Boolean).join(" · ")) : "",
    s?.error ? el("p", { class: "error" }, s.error) : "",
    ...section("Inside", inside.map((x) => el("li", {}, go(x.id), said(x.id)))),
    ...section("Leads to", out.map((l) => line(l, l.to)), "to"),
    ...section("Reached from", into.map((l) => line(l, l.from)), "from"),
    ...turns(p.id, openTurns),
    p.source ? el("h3", {}, "In the code") : "",
    sourceBox,
    el("p", { class: "soft" }, `This part was ${MADE[p.origin] ?? p.origin}.`),
  );
  done();
}

const FEW = 8;
let allTurns = false;
const MAX_TURNS = 200;
function turns(id, open) {
  const evs = shown().filter((e) => e.on === id);
  if (!evs.length) return [];
  const t0 = state.start;
  return [
    el("h3", {}, "In this run"),
    evs.length > FEW ? el("button", { class: "linkish", onclick: () => ((allTurns = !allTurns), details(false)) }, allTurns ? "Show fewer" : `Show ${evs.length > MAX_TURNS ? `the last ${MAX_TURNS} of ${evs.length}` : `all ${evs.length}`}`) : "",
    ...evs.slice(allTurns ? -MAX_TURNS : -FEW).map((e) => {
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
  $("marks").replaceChildren(...evs.flatMap((e, i) => (e.state === "failed" ? [el("i", { style: `left:calc(8px + (100% - 16px) * ${(i + 1) / evs.length})` })] : [])));
  $("clock").textContent = evs.length ? `${until ?? evs.length} of ${evs.length} events · ${span((state.end ?? 0) - (state.start ?? 0))}` : "";
  $("totals").textContent = [money(state.costUsd), state.tokens ? `${state.tokens.toLocaleString()} tokens` : ""].filter(Boolean).join(" · ");
  const un = [...state.unmapped];
  $("unmapped").hidden = !un.length;
  if (un.length) $("unmapped").replaceChildren(el("strong", {}, `${un.length} not on the map`), el("ul", {}, ...un.map(([n, u]) => el("li", {}, `${n} ×${u.count}`, el("div", { class: "soft" }, u.why ?? "")))));
  paint();
  followActive();
  details(false);
  if (until === null) announce();
}

/** For someone listening instead of looking: only what changed, and only what matters. */
let told = "";
function announce() {
  const o = overview(state, parts);
  const news = [...o.failed.filter((s) => s.state === "failed").map((s) => `${parts.get(s.id).label} failed`), ...o.waiting.map((s) => `${parts.get(s.id).label} is waiting`)].join(". ");
  if (news !== told) $("say").textContent = told = news;
}

function pickRun(id, keep) {
  run = id;
  until = null;
  stop();
  refresh();
  if (!keep) remember();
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

setInterval(() => {
  if (until !== null || ![...state.parts.values()].some((s) => s.openCount)) return;
  paint();
  if (!selected) details(false);
}, 1000);

// --- Finding, and keys

let hits = [];
let at = 0;
function offer() {
  const q = $("find").value.trim();
  hits = find(map, q).slice(0, 12);
  at = 0;
  $("found").hidden = !q;
  $("find").setAttribute("aria-expanded", String(!!q));
  $("found").replaceChildren(...(hits.length ? hits.map((p, i) => el("li", { id: `hit-${i}`, role: "option", class: p.kind, onpointerdown: (e) => (e.preventDefault(), take(p.id)) },
    p.label, el("span", { class: "kind" }, p.kind), el("div", { class: "soft" }, [p.parent ? `in ${parts.get(p.parent).label}` : "", p.source ? `${p.source.file}:${p.source.line}` : ""].filter(Boolean).join(" · ")))) : [el("li", { class: "soft" }, `Nothing matches "${q}".`)]));
  point();
}
function point() {
  [...$("found").children].forEach((li, i) => li.setAttribute("aria-selected", String(hits.length > 0 && i === at)));
  if (hits.length) $("find").setAttribute("aria-activedescendant", `hit-${at}`);
  else $("find").removeAttribute("aria-activedescendant");
  $("found").children[at]?.scrollIntoView({ block: "nearest" });
}
function shut() {
  $("find").value = "";
  $("found").hidden = true;
  $("find").setAttribute("aria-expanded", "false");
}
async function take(id) {
  shut();
  await select(id, { bring: true });
  headOf(id)?.focus({ preventScroll: true });
}
$("find").oninput = offer;
$("find").onblur = () => ($("found").hidden = true);
$("find").onkeydown = (e) => {
  if (e.key === "Escape") {
    shut();
    $("find").blur();
  } else if (e.key === "Enter" && hits[at] && $("find").value) take(hits[at].id);
  else if ((e.key === "ArrowDown" || e.key === "ArrowUp") && hits.length) {
    at = (at + (e.key === "ArrowDown" ? 1 : hits.length - 1)) % hits.length;
    point();
  } else return;
  e.preventDefault();
  e.stopPropagation();
};
addEventListener("keydown", (e) => {
  if (e.metaKey || e.ctrlKey || e.altKey || e.target.closest("input, select, textarea") || !map.parts.length) return;
  const onMap = e.target === document.body || canvas.contains(e.target);
  if (e.key === "/") $("find").focus();
  else if (e.key === "Escape") select(null);
  else if (e.key === "f" || e.key === "F") whole();
  else if (e.key === "+" || e.key === "=") letGo(), zoom(1.3);
  else if (e.key === "-") letGo(), zoom(1 / 1.3);
  else if (e.key === " " && e.target === document.body && !$("player").hidden) $("play").click();
  else if (e.key.startsWith("Arrow") && onMap) {
    const from = selected ? boxOf(selected) : null;
    const to = from ? neighbour(layout.boxes, from, e.key) : firstBox();
    if (to) select(to.id, { bring: true, keep: selected ? "replace" : false }).then(() => headOf(to.id)?.focus({ preventScroll: true }));
  } else return;
  e.preventDefault();
});

await loadMap();
let first = true;
let opened = false;
const stream = new EventSource("/stream");
stream.addEventListener("open", () => (first = true));
stream.addEventListener("events", (e) => {
  onEvents(JSON.parse(e.data), first);
  first = false;
  if (!opened) recall();
  opened = true;
});
stream.addEventListener("map", () => {
  stream.close();
  location.reload();
});
details(true);
