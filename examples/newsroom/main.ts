import { flush, inRun, step } from "orchmap";
import { runEditor } from "./editor.ts";
import { drain, enqueueJob, type Handler } from "./queue.ts";
import { runWriter } from "./writer.ts";

const HANDLERS: Record<string, Handler> = {
  "plan-day": () => step("plan-day", () => runEditor()),
  "write-story": runWriter,
};

await inRun(`day-${new Date().toISOString().slice(0, 19)}`, async () => {
  enqueueJob("plan-day", {});
  await drain(HANDLERS);
});
await flush();
