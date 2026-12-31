/**
 * OpenTelemetry in: OTLP/HTTP JSON spans, read by the GenAI conventions
 * (invoke_agent, execute_tool, chat). A span arrives when it has ended, so
 * these show finished work; live "running" needs events from the helper.
 */

import type { RunEvent } from "./events.ts";

interface Span {
  traceId: string;
  spanId: string;
  parentSpanId?: string;
  name: string;
  startTimeUnixNano: string | number;
  endTimeUnixNano: string | number;
  attributes?: Array<{ key: string; value: Record<string, unknown> }>;
  status?: { code?: number | string; message?: string };
}

const HELD_MS = 60_000;

export class OtelReader {
  /** Names of spans seen, so a span can be told which agent it ran inside. */
  private seen = new Map<string, { parent?: string; place: string | null; at: number }>();
  /** Model calls whose agent has not arrived yet: children end, and are sent, before their parents. */
  private held: Array<{ span: Span; at: number }> = [];

  read(body: unknown, now = Date.now()): RunEvent[] {
    const spans: Span[] = [];
    const b = body as { resourceSpans?: Array<{ scopeSpans?: Array<{ spans?: Span[] }> }> };
    for (const r of b?.resourceSpans ?? []) for (const s of r.scopeSpans ?? []) for (const x of s.spans ?? []) if (x?.spanId && x.traceId) spans.push(x);
    for (const s of spans) this.seen.set(key(s, s.spanId), { parent: s.parentSpanId || undefined, place: placeOf(s), at: now });
    for (const [k, v] of this.seen) if (now - v.at > 10 * HELD_MS) this.seen.delete(k);
    const out: RunEvent[] = [];
    const work = [...this.held.splice(0), ...spans.map((span) => ({ span, at: now }))];
    for (const w of work) {
      const own = placeOf(w.span);
      const { agent, complete } = this.agentOf(w.span);
      if (!own && !agent && !complete && now - w.at < HELD_MS) this.held.push(w);
      else if (own || agent || isGenAi(w.span)) out.push(...events(w.span, own ?? agent ?? w.span.name, own ? agent : undefined, !own));
    }
    return out;
  }

  private agentOf(s: Span): { agent?: string; complete: boolean } {
    const named = attr(s, "gen_ai.agent.name");
    if (named && op(s) !== "invoke_agent") return { agent: String(named), complete: true };
    for (let p = s.parentSpanId, n = 0; p && n < 100; n++) {
      const up = this.seen.get(key(s, p));
      if (!up) return { complete: false };
      if (up.place) return { agent: up.place, complete: true };
      p = up.parent;
    }
    return { complete: true };
  }
}

const key = (s: Span, id: string) => `${s.traceId}/${id}`;
const op = (s: Span) => attr(s, "gen_ai.operation.name") ?? /^(invoke_agent|execute_tool|create_agent)\b/.exec(s.name)?.[1];
const isGenAi = (s: Span) => s.attributes?.some((a) => a.key.startsWith("gen_ai.")) ?? false;

function attr(s: Span, name: string): string | number | undefined {
  const v = s.attributes?.find((a) => a.key === name)?.value;
  const x = v && (v.stringValue ?? v.intValue ?? v.doubleValue);
  return typeof x === "string" || typeof x === "number" ? x : undefined;
}

/** The name a span gives its part, if it is one: ours first, then the tool or agent. */
function placeOf(s: Span): string | null {
  const own = attr(s, "orchmap.part");
  if (own) return String(own);
  const o = op(s);
  if (o === "execute_tool") return String(attr(s, "gen_ai.tool.name") ?? s.name.replace(/^execute_tool\s+/, ""));
  if (o === "invoke_agent") return String(attr(s, "gen_ai.agent.name") ?? s.name.replace(/^invoke_agent\s+/, ""));
  return null;
}

function events(s: Span, part: string, within: string | undefined, note: boolean): RunEvent[] {
  const run = String(attr(s, "orchmap.run") ?? attr(s, "gen_ai.conversation.id") ?? s.traceId);
  const ms = (x: string | number) => Number(BigInt(x) / 1_000_000n);
  const failed = s.status?.code === 2 || s.status?.code === "STATUS_CODE_ERROR";
  const num = (n: string) => {
    const v = Number(attr(s, n));
    return Number.isFinite(v) ? v : undefined;
  };
  const end = { tokensIn: num("gen_ai.usage.input_tokens"), tokensOut: num("gen_ai.usage.output_tokens"), ...(failed ? { error: s.status?.message ?? "failed" } : {}) };
  // A model call is a turn of its agent, not a part of its own.
  if (note) return [{ run, part, state: "note", at: ms(s.endTimeUnixNano), label: s.name, ...end }];
  return [
    { run, part, within, state: "running", at: ms(s.startTimeUnixNano), id: s.spanId },
    { run, part, within, state: failed ? "failed" : "done", at: ms(s.endTimeUnixNano), id: s.spanId, ...end },
  ];
}
