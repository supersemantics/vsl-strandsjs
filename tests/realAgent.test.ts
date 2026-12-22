/**
 * End-to-end through a real Strands Agent (TypeScript SDK), no credentials: a
 * scripted model asks for tool calls, Strands' own event loop runs the
 * intervention, and the tests check what the tool, the model and the caller
 * each see.
 */

import { describe, expect, it } from "vitest";
import { Agent, tool } from "@strands-agents/sdk";
import {
  Enforcement,
  GammaEstimate,
  Invariant,
  InvariantViolation,
  PreNode,
  ROBUST_GAMMA_DEFAULT_THRESHOLD,
  VerbaLedger,
} from "@supersemantics/vsl-core";
import { StrandsAdapter, VSLGateDenied, VSLToolGate, type OnDenial } from "../src/index.js";
import { ScriptedModel, resultText } from "./scriptedModel.js";

const REFUND_LIMIT = 500;

function setup(amount: number, options: { onDenial?: OnDenial; ledger?: VerbaLedger; decisionId?: string } = {}) {
  const executed: number[] = [];
  const { ledger, decisionId } = options;
  const issueRefund = tool({
    name: "issue_refund",
    description: "Issue a refund.",
    inputSchema: { type: "object", properties: { amount: { type: "number" } }, required: ["amount"] },
    callback: async (input) => {
      const value = (input as { amount: number }).amount;
      executed.push(value);
      if (ledger) await ledger.writeAction("refund-agent", "issue_refund", { decisionId: decisionId! });
      return `REFUNDED ${value}`;
    },
  });
  const gate = new StrandsAdapter({ identityKey: "refund-agent" }).compilePreNode(
    new PreNode({
      name: "refund-within-policy",
      description: "Refunds stay inside the limit.",
      monitor: async (candidate) => {
        const value = Number((candidate as { amount?: unknown }).amount ?? 0);
        const estimate = new GammaEstimate({ gammaHat: value > 0 ? REFUND_LIMIT / value : 0 });
        if (ledger) {
          await ledger.writeGateDecision("refund-agent", "refund-within-policy", {
            estimate,
            gammaThreshold: ROBUST_GAMMA_DEFAULT_THRESHOLD,
            decisionId,
          });
        }
        return estimate;
      },
    })
  );
  const model = new ScriptedModel([["issue_refund", { amount }]]);
  const vslGate = new VSLToolGate({ issue_refund: gate }, { onDenial: options.onDenial });
  const agent = new Agent({ model, tools: [issueRefund], interventions: [vslGate], printer: false });
  return { agent, model, executed, vslGate };
}

describe("VSLToolGate on a real Strands agent", () => {
  it("runs the tool when the gate allows it", async () => {
    const { agent, vslGate, executed, model } = setup(100);
    const result = await vslGate.invoke(agent, "refund");
    expect(executed).toEqual([100]);
    expect(String(result).trim()).toBe("done");
    expect(model.toolResults[0]?.status).toBe("success");
  });

  it("aborts on a denial: tool never runs, model not called again, gate.invoke throws", async () => {
    const { agent, vslGate, executed, model } = setup(900);
    const error = await vslGate.invoke(agent, "refund").catch((e: unknown) => e);
    expect(error).toBeInstanceOf(VSLGateDenied);
    expect((error as VSLGateDenied).denial.identityKey).toBe("refund-agent");
    expect((error as VSLGateDenied).toolName).toBe("issue_refund");
    expect(executed).toEqual([]);
    expect(model.modelCalls).toBe(1);
  });

  it("plain agent.invoke resolves as cancelled and the denial is on the gate", async () => {
    const { agent, vslGate, executed } = setup(900);
    const result = await agent.invoke("refund");
    expect(result.stopReason).toBe("cancelled");
    expect(executed).toEqual([]);
    expect(vslGate.denialsFor(agent)).toHaveLength(1);
    expect(() => vslGate.throwIfDenied(agent)).toThrow(VSLGateDenied);
  });

  it("agent.stream is gated the same way", async () => {
    const { agent, vslGate, executed } = setup(900);
    for await (const _event of agent.stream("refund")) {
      // drain
    }
    expect(executed).toEqual([]);
    expect(() => vslGate.throwIfDenied(agent)).toThrow(VSLGateDenied);
  });

  it("returnToModel hands the model the denial and the run continues", async () => {
    const { agent, vslGate, executed, model } = setup(900, { onDenial: "returnToModel" });
    const result = await agent.invoke("refund");
    expect(executed).toEqual([]);
    expect(String(result).trim()).toBe("done");
    expect(model.toolResults[0]?.status).toBe("error");
    expect(resultText(model.toolResults[0]!)).toContain("refund-within-policy");
    expect(vslGate.denialsFor(agent)).toHaveLength(1);
  });

  it("the agent can be used again after an abort, and old denials are cleared", async () => {
    const { agent, vslGate, model } = setup(900);
    await expect(vslGate.invoke(agent, "refund")).rejects.toBeInstanceOf(VSLGateDenied);
    model.calls = [];
    const result = await vslGate.invoke(agent, "anything else?");
    expect(String(result).trim()).toBe("done");
    expect(vslGate.denialsFor(agent)).toEqual([]);
  });

  it.each([
    [100, [100]],
    [900, []],
  ])("the ledger shows the gate held before the tool (amount %d)", async (amount, expected) => {
    const ledger = new VerbaLedger();
    const decisionId = `refund-${amount}`;
    const { agent, vslGate, executed } = setup(amount, { ledger, decisionId });
    await vslGate.invoke(agent, "refund").catch(() => undefined);
    expect(executed).toEqual(expected);
    expect(await ledger.enforcement(decisionId)).toBe(Enforcement.BEFORE_ACTION);
    expect(await ledger.verifyIntegrity()).toBe(true);
  });

  it("an invariant denial reaches the caller as its specific type", async () => {
    const executed: number[] = [];
    const issueRefund = tool({
      name: "issue_refund",
      description: "Issue a refund.",
      inputSchema: { type: "object", properties: { amount: { type: "number" } } },
      callback: (input) => {
        executed.push((input as { amount: number }).amount);
        return "ok";
      },
    });
    const cap = new StrandsAdapter().compileInvariant(
      new Invariant({ name: "refund-hard-cap", description: "d", rule: async (c) => Number((c as { amount?: unknown }).amount) <= REFUND_LIMIT })
    );
    const vslGate = new VSLToolGate({ issue_refund: cap });
    const agent = new Agent({
      model: new ScriptedModel([["issue_refund", { amount: 5000 }]]),
      tools: [issueRefund],
      interventions: [vslGate],
      printer: false,
    });
    const error = (await vslGate.invoke(agent, "refund").catch((e: unknown) => e)) as VSLGateDenied;
    expect(error.denial).toBeInstanceOf(InvariantViolation);
    expect(executed).toEqual([]);
  });

  it.each([
    [["issue_refund", "lookup_order"], []],
    [["lookup_order", "issue_refund"], ["lookup_order"]],
  ])("what else in the turn runs after an abort (%j)", async (order, expectedRan) => {
    const ran: string[] = [];
    const make = (name: string) =>
      tool({
        name,
        description: name,
        inputSchema: { type: "object", properties: {} },
        callback: async () => {
          await new Promise((resolve) => setTimeout(resolve, 10));
          ran.push(name);
          return "ok";
        },
      });
    const never = new StrandsAdapter().compileInvariant(new Invariant({ name: "never", description: "d", rule: async () => false }));
    const vslGate = new VSLToolGate({ issue_refund: never });
    const agent = new Agent({
      model: new ScriptedModel(order.map((name) => [name, {}] as [string, Record<string, unknown>])),
      tools: [make("issue_refund"), make("lookup_order")],
      interventions: [vslGate],
      printer: false,
    });
    await expect(vslGate.invoke(agent, "go")).rejects.toBeInstanceOf(VSLGateDenied);
    expect(ran).toEqual(expectedRan);
  });

  it("hooks that rewrite arguments run before the gate", async () => {
    const seen: unknown[] = [];
    const issueRefund = tool({
      name: "issue_refund",
      description: "Issue a refund.",
      inputSchema: { type: "object", properties: { amount: { type: "number" } } },
      callback: () => "ok",
    });
    const vslGate = new VSLToolGate({ issue_refund: async (c) => void seen.push(c) });
    const agent = new Agent({
      model: new ScriptedModel([["issue_refund", { amount: 10 }]]),
      tools: [issueRefund],
      interventions: [vslGate],
      printer: false,
    });
    const { BeforeToolCallEvent } = await import("@strands-agents/sdk");
    agent.addHook(BeforeToolCallEvent, (event) => {
      event.toolUse = { ...event.toolUse, input: { amount: 20 } };
    });
    await agent.invoke("refund");
    expect(seen).toEqual([{ amount: 20 }]);
  });
});
