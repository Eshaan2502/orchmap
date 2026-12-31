import { step } from "orchmap";
import { client, pause, type Reply } from "./model.ts";
import { enqueueJob } from "./queue.ts";

interface Story {
  title: string;
  stage: "outline" | "write" | "review" | "done";
  status: string;
}

const stories = new Map<string, Story>();
const save = (title: string, change: Partial<Story>) => stories.set(title, { ...(stories.get(title) ?? { title, stage: "outline", status: "writing" }), ...change });

const say = (text: string, costUsd: number): Reply[] => [{ text, toolCalls: [], costUsd }];

async function outlineStory(title: string) {
  await step("outline", async (s) => {
    const r = await client.messages.create({ system: "Outline the story in five points.", turn: 0, script: say(`1. Why slugs love ${title}…`, 0.01) });
    s.note({ costUsd: r.costUsd, data: r.text });
  });
  save(title, { stage: "write" });
}

async function writeStory(title: string) {
  await step("write", async (s) => {
    const r = await client.messages.create({ system: "Write the story from the outline.", turn: 0, script: say("Slugs come out at dusk…", 0.04) });
    s.note({ costUsd: r.costUsd, data: r.text });
  });
  save(title, { stage: "review" });
}

async function reviewStory(title: string) {
  await step("review", () => pause(300));
  save(title, { stage: "done", status: "awaiting-approval" });
}

/** The writer: one stage per job, back on the queue in between. */
export async function runWriter(payload: Record<string, unknown>) {
  const title = String(payload.title);
  const stage = stories.get(title)?.stage ?? "outline";
  await step("write-story", async () => {
    if (stage === "outline") await outlineStory(title);
    else if (stage === "write") await writeStory(title);
    else if (stage === "review") await reviewStory(title);
  });
  if (stories.get(title)!.stage !== "done") enqueueJob("write-story", { title });
  else await step("awaiting-approval", async (s) => {
    s.waiting("An editor reads it");
    await pause(1500);
  });
}
