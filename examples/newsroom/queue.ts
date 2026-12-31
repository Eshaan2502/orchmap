/** A tiny in-memory queue: one job at a time, oldest first. */
export type Handler = (payload: Record<string, unknown>) => Promise<void>;

const waiting: Array<{ type: string; payload: Record<string, unknown> }> = [];

export function enqueueJob(type: string, payload: Record<string, unknown>) {
  waiting.push({ type, payload });
}

export async function drain(handlers: Record<string, Handler>) {
  for (let job = waiting.shift(); job; job = waiting.shift()) await handlers[job.type](job.payload);
}
