import { step } from "orchmap";
import { client, pause, type Reply } from "./model.ts";
import { enqueueJob } from "./queue.ts";

const EDITOR_SYSTEM = "You run a small gardening magazine. Look at what readers ask, then assign today's stories.";

const tools = [
  {
    name: "reader_questions",
    description: "What readers asked this week.",
    parameters: {},
    run: async () => "How do I keep slugs off lettuce? When should I prune roses?",
  },
  {
    name: "search_archive",
    description: "Stories already published on a subject.",
    parameters: { subject: "string" },
    run: async () => "Nothing on slugs since 2023.",
  },
  {
    name: "assign_story",
    description: "Give a story to the writer.",
    parameters: { title: "string" },
    run: async (input: Record<string, string>) => {
      enqueueJob("write-story", { title: input.title, stage: "outline" });
      return "Assigned.";
    },
  },
];

const script: Reply[] = [
  { text: "", toolCalls: [{ name: "reader_questions", input: {} }], costUsd: 0.004 },
  { text: "", toolCalls: [{ name: "search_archive", input: { subject: "slugs" } }], costUsd: 0.006 },
  { text: "", toolCalls: [{ name: "assign_story", input: { title: "Keeping slugs off lettuce" } }], costUsd: 0.007 },
  { text: "One story assigned.", toolCalls: [], costUsd: 0.003 },
];

/** The planning agent: calls tools until it has assigned the day's stories. */
export async function runEditor() {
  await step("run-editor", async (s) => {
    for (let turn = 0; turn < 10; turn++) {
      const reply = await client.messages.create({ system: EDITOR_SYSTEM, turn, script });
      s.note({ label: `turn ${turn + 1}`, costUsd: reply.costUsd, data: reply.text || reply.toolCalls });
      if (!reply.toolCalls.length) return;
      for (const call of reply.toolCalls) {
        const tool = tools.find((t) => t.name === call.name)!;
        await step(call.name, async () => {
          await pause(250);
          return tool.run(call.input);
        }, { data: call.input });
      }
    }
  });
}
