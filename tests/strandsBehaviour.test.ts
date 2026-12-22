/**
 * Pins the @strands-agents/sdk behaviour VSLToolGate's design rests on. If a
 * Strands release changes it, these tests say so, and the README's "Why a
 * denial is never thrown inside Strands" section needs another look.
 */

import { describe, expect, it, vi } from "vitest";
import { Agent, InterventionActions, InterventionHandler, tool } from "@strands-agents/sdk";
import { ScriptedModel } from "./scriptedModel.js";

function refundTool(ran: number[]) {
  return tool({
    name: "issue_refund",
    description: "Issue a refund.",
    inputSchema: { type: "object", properties: { amount: { type: "number" } } },
    callback: (input) => {
      ran.push((input as { amount: number }).amount);
      return "ok";
    },
  });
}

describe("Strands TypeScript SDK behaviour", () => {
  it("a plain deny stops the tool but not the run (fail-open at the run level)", async () => {
    class DenyAll extends InterventionHandler {
      readonly name = "deny-all";
      override beforeToolCall() {
        return InterventionActions.deny("no");
      }
    }
    const ran: number[] = [];
    const model = new ScriptedModel([["issue_refund", { amount: 900 }]]);
    const agent = new Agent({ model, tools: [refundTool(ran)], interventions: [new DenyAll()], printer: false });
    const result = await agent.invoke("refund");
    expect(ran).toEqual([]);
    expect(result.stopReason).toBe("endTurn");
    expect(model.modelCalls).toBe(2); // the model was handed "DENIED: no" and carried on
  });

  it("throwing from beforeToolCall is NOT safe: the cleanup drain can run the tool", async () => {
    class Throws extends InterventionHandler {
      readonly name = "throws";
      override async beforeToolCall(): Promise<never> {
        throw new Error("blocked");
      }
    }
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const ran: number[] = [];
    const model = new ScriptedModel([["issue_refund", { amount: 900 }]]);
    const agent = new Agent({ model, tools: [refundTool(ran)], interventions: [new Throws()], printer: false });
    await expect(agent.invoke("refund")).rejects.toThrow("blocked");
    warn.mockRestore();
    // The caller saw the error, yet the guarded tool ran during cleanup.
    expect(ran).toEqual([900]);
  });
});
