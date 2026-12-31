/**
 * Stands in for a model provider, so the example runs without a key. The shape
 * is the usual one: messages in, text or tool calls out.
 */
export interface Reply {
  text: string;
  toolCalls: Array<{ name: string; input: Record<string, string> }>;
  costUsd: number;
}

const pause = (ms: number) => new Promise((r) => setTimeout(r, ms * Number(process.env.PACE ?? 1)));

export const client = {
  messages: {
    async create(x: { system: string; turn: number; script: Reply[] }): Promise<Reply> {
      await pause(500);
      return x.script[Math.min(x.turn, x.script.length - 1)];
    },
  },
};
export { pause };
