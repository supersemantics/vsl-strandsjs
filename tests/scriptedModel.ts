/**
 * A scripted Strands model: on a user turn it asks for the scripted tool
 * calls, on a tool-result turn it says "done". Records every tool result it is
 * handed and counts its calls. No credentials.
 */

import { Model } from "@strands-agents/sdk";

type Json = Record<string, unknown>;

export class ScriptedModel extends Model {
  modelCalls = 0;
  readonly toolResults: Json[] = [];

  constructor(public calls: Array<[string, Json]>) {
    super();
  }

  updateConfig(): void {}

  getConfig() {
    return {} as ReturnType<Model["getConfig"]>;
  }

  async *stream(messages: Parameters<Model["stream"]>[0]): AsyncIterable<never> {
    this.modelCalls += 1;
    const last = JSON.parse(JSON.stringify(messages[messages.length - 1])) as { content?: Json[] };
    const results = (last.content ?? []).flatMap((block) => (block.toolResult ? [block.toolResult as Json] : []));
    this.toolResults.push(...results);
    const events: Json[] = [{ type: "modelMessageStartEvent", role: "assistant" }];
    if (results.length > 0 || this.calls.length === 0) {
      events.push(
        { type: "modelContentBlockDeltaEvent", delta: { type: "textDelta", text: "done" } },
        { type: "modelContentBlockStopEvent" },
        { type: "modelMessageStopEvent", stopReason: "endTurn" }
      );
    } else {
      this.calls.forEach(([name, input], index) => {
        events.push(
          { type: "modelContentBlockStartEvent", start: { type: "toolUseStart", name, toolUseId: `t${this.modelCalls}-${index}` } },
          { type: "modelContentBlockDeltaEvent", delta: { type: "toolUseInputDelta", input: JSON.stringify(input) } },
          { type: "modelContentBlockStopEvent" }
        );
      });
      events.push({ type: "modelMessageStopEvent", stopReason: "toolUse" });
    }
    for (const event of events) yield event as never;
  }
}

export function resultText(toolResult: Json): string {
  return ((toolResult.content as Json[] | undefined) ?? []).map((c) => String(c.text ?? "")).join(" ");
}
