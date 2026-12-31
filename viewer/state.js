/** What each part is doing, worked out from a run's events. No page code here, so it can be tested. */

/** @param {Array<any>} events in the order received @param {Map<string, any>} parts by id */
export function runState(events, parts) {
  const at = new Map();
  const unmapped = new Map();
  let costUsd = 0;
  let tokens = 0;
  const get = (id) => {
    if (!at.has(id)) at.set(id, { open: new Map(), runs: 0, failed: 0, costUsd: 0, tokens: 0, ms: 0, last: null, label: null, error: null, first: Infinity, events: 0 });
    return at.get(id);
  };
  for (const e of events) {
    costUsd += e.costUsd ?? 0;
    tokens += (e.tokensIn ?? 0) + (e.tokensOut ?? 0);
    if (!e.on) {
      const u = unmapped.get(e.part) ?? { count: 0, why: e.why };
      u.count++;
      unmapped.set(e.part, u);
      continue;
    }
    const s = get(e.on);
    s.events++;
    s.first = Math.min(s.first, e.at);
    s.costUsd += e.costUsd ?? 0;
    s.tokens += (e.tokensIn ?? 0) + (e.tokensOut ?? 0);
    if (e.label) s.label = e.label;
    if (e.state === "note") continue;
    const key = e.id ?? "";
    if (e.state === "running" || e.state === "waiting") {
      const was = s.open.get(key);
      s.open.set(key, { state: e.state, since: was?.since ?? e.at });
      continue;
    }
    const was = s.open.get(key);
    if (was) s.ms += Math.max(0, e.at - was.since);
    s.open.delete(key);
    s.runs++;
    if (e.state === "failed") {
      s.failed++;
      s.error = e.error ?? "failed";
    }
    s.last = e.state;
  }
  const out = new Map();
  for (const [id, s] of at) {
    const open = [...s.open.values()];
    const state = open.some((o) => o.state === "running") ? "running" : open.length ? "waiting" : s.last;
    out.set(id, { state, since: open.length ? Math.min(...open.map((o) => o.since)) : null, openCount: open.length, runs: s.runs, failed: s.failed, costUsd: s.costUsd, tokens: s.tokens, ms: s.ms, label: s.label, error: s.error, first: s.first, events: s.events, inner: false });
  }
  for (const [id, s] of out) Object.assign(s, { ownCost: s.costUsd, ownTokens: s.tokens, said: at.get(id).label });
  // A box shows what is going on inside it, and what all of it cost.
  for (const [id, s] of [...out]) {
    if (!at.has(id)) continue;
    const own = at.get(id);
    for (let p = parts.get(parts.get(id)?.parent); p; p = parts.get(p.parent)) {
      const up = out.get(p.id) ?? { state: null, since: null, openCount: 0, runs: 0, failed: 0, costUsd: 0, tokens: 0, ms: 0, label: null, error: null, first: Infinity, events: 0, inner: true, ownCost: 0, ownTokens: 0, said: null };
      up.costUsd += own.costUsd;
      up.tokens += own.tokens;
      up.first = Math.min(up.first, s.first);
      if (up.inner) up.state = stronger(up.state, s.state);
      out.set(p.id, up);
    }
  }
  return { parts: out, unmapped, costUsd, tokens, start: events[0]?.at ?? null, end: events.at(-1)?.at ?? null };
}

const RANK = { running: 4, waiting: 3, failed: 2, done: 1 };
const stronger = (a, b) => ((RANK[b] ?? 0) > (RANK[a] ?? 0) ? b : a);

/** A line counts as used once both its ends have run, the far one not before the near one. */
export function travelled(state, from, to) {
  const a = state.parts.get(from);
  const b = state.parts.get(to);
  return !!a && !!b && a.first <= b.first;
}

export const money = (n) => (n === 0 ? "" : n < 0.01 ? "<$0.01" : `$${n.toFixed(2)}`);
export function span(ms) {
  if (ms < 1000) return `${Math.round(ms)} ms`;
  const s = Math.round(ms / 1000);
  if (s < 60) return `${s} s`;
  const m = Math.floor(s / 60);
  return m < 60 ? `${m} min ${s % 60} s` : `${Math.floor(m / 60)} h ${m % 60} min`;
}

/** What someone opening a run wants first: what broke, what is going on, where the money or time went. */
export function overview(state, parts) {
  const own = [...state.parts].filter(([id, s]) => !s.inner && parts.has(id)).map(([id, s]) => ({ id, ...s }));
  const is = (w) => own.filter((s) => s.state === w).sort((a, b) => a.since - b.since);
  // A job is "running" because its stage is: name the stage.
  const busy = is("running");
  const above = new Set(busy.flatMap((s) => up(parts, s.id)));
  const paid = own.filter((s) => s.ownCost > 0).sort((a, b) => b.ownCost - a.ownCost);
  const holders = new Set(own.flatMap((s) => up(parts, s.id)));
  const timed = own.filter((s) => s.ms > 0 && !holders.has(s.id)).sort((a, b) => b.ms - a.ms);
  return { failed: own.filter((s) => s.failed).sort((a, b) => (b.state === "failed") - (a.state === "failed")), running: busy.filter((s) => !above.has(s.id)), waiting: is("waiting"), paid, timed };
}

/** The boxes a part sits in, nearest first. */
export function up(parts, id) {
  const out = [];
  for (let p = parts.get(parts.get(id)?.parent); p && !out.includes(p.id); p = parts.get(p.parent)) out.push(p.id);
  return out;
}

/** The strongest thing going on among everything inside a box, for when the box is closed. */
export function insideOf(state, parts, id) {
  let best = null;
  for (const [k, s] of state.parts) if (!s.inner && s.state && s.state !== "done" && up(parts, k).includes(id)) {
    const rank = { failed: 3, running: 2, waiting: 1 }[s.state] * 100 + up(parts, k).length;
    if (!best || rank > best.rank) best = { id: k, state: s.state, rank };
  }
  return best;
}

/** Every part control can come from (dir "from") or go to (dir "to"), as steps outwards. Data reads and writes are not control. */
export function trace(map, id, dir) {
  const parts = new Map(map.parts.map((p) => [p.id, p]));
  const links = map.links.filter((l) => l.kind !== "reads" && l.kind !== "writes");
  const seen = new Set([id]);
  const steps = [];
  // Being inside something means whatever starts that thing leads here too; and starting a thing starts what is in it.
  const inside = (x) => map.parts.filter((p) => p.parent === x).map((p) => p.id);
  const same = (x) => {
    if (dir === "from") return [x, ...up(parts, x)];
    const all = [x];
    for (let i = 0; i < all.length; i++) all.push(...inside(all[i]).filter((k) => !all.includes(k)));
    return all;
  };
  for (let edge = same(id); edge.length; ) {
    const next = new Set();
    for (const l of links) {
      const [near, far] = dir === "from" ? [l.to, l.from] : [l.from, l.to];
      if (edge.includes(near) && !seen.has(far) && parts.has(far)) next.add(far);
    }
    if (!next.size) break;
    for (const n of next) seen.add(n);
    steps.push([...next]);
    edge = [...new Set([...next].flatMap(same))];
  }
  return steps;
}

/** Where to start reading: what nothing else on the map starts, and which starts something. */
export function entries(map) {
  const parts = new Map(map.parts.map((p) => [p.id, p]));
  const tops = map.parts.filter((p) => !p.parent && p.kind !== "store" && p.kind !== "service");
  const root = (id) => up(parts, id).at(-1) ?? id;
  const links = map.links.map((l) => [root(l.from), root(l.to)]).filter(([a, b]) => a !== b);
  return tops.filter((p) => links.some(([a]) => a === p.id) && !links.some(([, b]) => b === p.id)).map((p) => p.id);
}

/** Best matches first: by name, then by where it is, then by what it says it does. */
export function find(map, q) {
  const flat = (s) => (s ?? "").toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();
  const words = flat(q).split(" ").filter(Boolean);
  if (!words.length) return [];
  const all = words.join(" ");
  return map.parts.flatMap((p) => {
    const names = [p.label, p.id, ...(p.names ?? [])].map(flat);
    const has = (t) => words.every((w) => t.includes(w));
    const score = names.includes(all) ? 5 : names.some((n) => n.startsWith(all)) ? 4 : names.some(has) ? 3 : has(flat(`${p.label} ${p.kind} ${p.source?.file}`)) ? 2 : has(flat(p.summary)) ? 1 : 0;
    return score ? [{ p, score }] : [];
  }).sort((a, b) => b.score - a.score || a.p.label.length - b.p.label.length).map((x) => x.p);
}

/** The next box over in a direction, preferring one straight ahead. */
export function neighbour(boxes, from, dir) {
  const mid = (b) => [b.x + b.w / 2, b.y + Math.min(b.h, 52) / 2];
  const [x, y] = mid(from);
  let best = null;
  for (const b of boxes) {
    const [bx, by] = mid(b);
    const [dx, dy] = [bx - x, by - y];
    const [along, off] = { ArrowRight: [dx, dy], ArrowLeft: [-dx, dy], ArrowDown: [dy, dx], ArrowUp: [-dy, dx] }[dir];
    if (b.id === from.id || along <= 1) continue;
    const cost = along + Math.abs(off) * 2.5;
    if (!best || cost < best.cost) best = { b, cost };
  }
  return best?.b ?? null;
}
