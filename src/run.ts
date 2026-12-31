/**
 * The helper a running system uses:
 *
 *   import { step } from "orchmap";
 *   await step("research", () => research(topic));
 *
 * Without ORCHMAP_URL in the environment it does nothing but call your
 * function. It never throws, never slows the work, and never keeps a process alive.
 */

import { AsyncLocalStorage } from "node:async_hooks";
import { randomUUID } from "node:crypto";
import type { RunEvent, State } from "./events.ts";

export type { RunEvent, State } from "./events.ts";

const context = new AsyncLocalStorage<{ run: string; part?: string }>();
const processRun = `run-${new Date().toISOString().slice(0, 19)}-${randomUUID().slice(0, 4)}`;

export interface StepOptions {
  /** The run this belongs to; inherited from the enclosing step. */
  run?: string;
  label?: string;
  data?: unknown;
}

export interface StepHandle {
  /** Cost, tokens, or something to read later, without ending the step. */
  note(x: Partial<Omit<RunEvent, "run" | "part" | "state">>): void;
  waiting(label?: string): void;
  running(label?: string): void;
}

let pending: RunEvent[] = [];
let sending: Promise<void> | null = null;

/** Send one event as it is. */
export function emit(e: Omit<RunEvent, "run"> & { run?: string }): void {
  if (!process.env.ORCHMAP_URL) return;
  const c = context.getStore();
  pending.push({ at: Date.now(), ...e, run: e.run ?? c?.run ?? processRun });
  if (pending.length > 5000) pending.splice(0, pending.length - 5000);
  sending ??= new Promise<void>((r) => setTimeout(r, 20)).then(send).finally(() => (sending = null));
}

async function send() {
  while (pending.length) {
    const batch = pending.splice(0, 500);
    try {
      await fetch(new URL("/events", process.env.ORCHMAP_URL), { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(batch), signal: AbortSignal.timeout(2000) });
    } catch {
      // Nobody watching.
    }
  }
}

/** Wait until everything emitted so far has been sent. */
export async function flush(): Promise<void> {
  while (sending) await sending;
}

/** Run a function as one step of a part on the map. */
export async function step<T>(part: string, fn: (s: StepHandle) => Promise<T> | T, opts: StepOptions = {}): Promise<T> {
  const outer = context.getStore();
  const run = opts.run ?? outer?.run ?? processRun;
  const id = randomUUID();
  const say = (state: State, x: Partial<RunEvent> = {}) => emit({ run, part, id, within: outer?.part, state, ...x });
  say("running", { label: opts.label, data: opts.data });
  const handle: StepHandle = { note: (x) => say("note", x), waiting: (label) => say("waiting", { label }), running: (label) => say("running", { label }) };
  try {
    const out = await context.run({ run, part }, () => fn(handle));
    say("done");
    return out;
  } catch (err) {
    say("failed", { error: err instanceof Error ? err.message : String(err) });
    throw err;
  }
}

/** Name the run everything inside belongs to. */
export const inRun = <T>(run: string, fn: () => T): T => context.run({ run }, fn);
