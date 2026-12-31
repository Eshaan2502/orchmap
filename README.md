# orchmap

A map of your agent orchestration, drawn from your code, with live runs shown on it.

![A run moving across the map](docs/run.gif)

Trace viewers show what one run did. orchmap shows the system as it is built, before anything has run, and then shows each run moving across it: what is running, what is waiting and on what, what failed, what it cost. It works on hand-written loops and queues, not only on frameworks.

## Start

```sh
npx orchmap scan      # reads the code, writes orchmap.json
npx orchmap view      # opens the map at http://localhost:4747
```

No install, build or API key is needed for `scan`; it reads TypeScript and JavaScript as text. Commit `orchmap.json`: one part or link per line, so a pull request shows what changed in the flow.

## Where the map comes from

Every part and link carries proof: a file, a line and the text of that line. There are three sources, and the map says which one each entry came from.

1. **Rules** (`detected`). They find:
   - model calls through the OpenAI, Anthropic and Google SDKs, the AI SDK and the Claude Agent SDK, including calls through your own driver or an injected function
   - agents: a model call in a loop that handles tool calls, or one declared with an agent library
   - tools, queue handlers and the calls that queue them, code that branches on a stage, step or phase, LangGraph graphs, and statuses that wait for a person
2. **Your coding agent** (`proposed`). `orchmap scan --agent` has Claude Code read the code, read-only, and add what rules cannot follow: a job name picked at run time, an approval button, an outside service. A proposal whose quoted line is not in the file is thrown away. Proposed parts have dashed borders until someone confirms them.
3. **You** (`confirmed`). Edit labels, summaries and nesting in `orchmap.json`. Later scans add to the map and keep your edits.

Use another agent with `--agent-command`, or run `orchmap prompt`, paste it anywhere, and feed the answer to `orchmap apply`.

## Keep it true

```sh
npx orchmap check     # exit 1 when code and map disagree
```

It fails when an agent, tool or handoff appears in the code but not on the map, or when a mapped line is gone. Lines that only moved are fine. To leave something off on purpose, add its name, or `"from -> to"` for a link, to `ignore` in the map.

## Watch it run

```sh
npx orchmap watch --record run.jsonl
```

Then tell it what is happening, in either of two ways.

**The helper**, for any code:

```ts
import { step } from "orchmap";

await step("research", async (s) => {
  const r = await research(topic);
  s.note({ label: "turn 1", costUsd: r.cost, data: r.text });
});
```

Names are part ids, or the tool, job and function names already on the map. Start your system with `ORCHMAP_URL=http://localhost:4747`. Without that variable, `step` only calls your function.

**OpenTelemetry**, if you already emit GenAI spans (`invoke_agent`, `execute_tool`, `chat`):

```sh
OTEL_EXPORTER_OTLP_ENDPOINT=http://localhost:4747 OTEL_EXPORTER_OTLP_PROTOCOL=http/json
```

A span is sent when it ends, so OpenTelemetry shows finished steps. Use the helper to see steps while they run.

Anything that matches no part is listed as "not on the map", which is how you notice the map has fallen behind. Replay a recording with `orchmap view --events run.jsonl`.

You can also post events yourself: `POST /events` with `{ "run", "part", "state": "running" | "waiting" | "done" | "failed" | "note" }` and optionally `id`, `within`, `at`, `label`, `error`, `costUsd`, `tokensIn`, `tokensOut`, `data`.

## Try the example

A small hand-written pipeline with a scripted model, so it needs no key:

```sh
git clone https://github.com/Eshaan2502/orchmap && cd orchmap && npm ci && npm run build
node dist/cli.js watch examples/newsroom
# in another terminal (Node 22.18 or newer)
PACE=3 ORCHMAP_URL=http://localhost:4747 node examples/newsroom/main.ts
```

## Cover part of a repository, or see through a wrapper

```json
{
  "include": ["src/agents/**"],
  "detect": { "modelCalls": ["llm.ask"], "enqueueCalls": ["pushWork"] }
}
```

## Limits

- TypeScript and JavaScript only. Python is not read yet.
- Rules read syntax, not types. Calls through several layers of indirection need `detect` or the agent step.
- Runs are kept in memory (the last 50). Use `--record` to keep them.
- The page listens on your machine only. Recorded events hold whatever you put in `data`, so treat the file like a log.

## Licence

MIT
