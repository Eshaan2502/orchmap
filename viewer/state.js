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
  // A box shows what is going on inside it, and what all of it cost.
  for (const [id, s] of [...out]) {
    if (!at.has(id)) continue;
    const own = at.get(id);
    for (let p = parts.get(parts.get(id)?.parent); p; p = parts.get(p.parent)) {
      const up = out.get(p.id) ?? { state: null, since: null, openCount: 0, runs: 0, failed: 0, costUsd: 0, tokens: 0, ms: 0, label: null, error: null, first: Infinity, events: 0, inner: true };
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
