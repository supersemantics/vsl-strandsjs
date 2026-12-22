/**
 * VSLToolGate against mock BeforeToolCallEvents. tests/realAgent.test.ts
 * covers a real Strands Agent.
 */

import { describe, expect, it } from "vitest";
import { GammaEstimate, Invariant, InvariantViolation, PreNode } from "@supersemantics/vsl-core";
import type { BeforeToolCallEvent } from "@strands-agents/sdk";
import { StrandsAdapter } from "../src/adapter.js";
import { VSLGateDenied, VSLGateError, VSLToolGate, toolArguments } from "../src/integration.js";

const adapter = new StrandsAdapter({ identityKey: "refund-agent" });
const sufficient = adapter.compilePreNode(
  new PreNode({ name: "budget", description: "d", monitor: async () => new GammaEstimate({ gammaHat: 5 }) })
);
const insufficient = adapter.compilePreNode(
  new PreNode({ name: "budget", description: "d", monitor: async () => new GammaEstimate({ gammaHat: 0.1 }) })
);
const failing = adapter.compileInvariant(new Invariant({ name: "cap", description: "d", rule: async () => false }));

function mockEvent(name: string, input: unknown = {}) {
  const cancels: Array<{ message?: string }> = [];
  const agent = { cancel: (options?: { message?: string }) => cancels.push(options ?? {}) };
  const event = { agent, toolUse: { name, toolUseId: "t1", input } } as unknown as BeforeToolCallEvent;
  return { event, agent, cancels };
}

describe("VSLToolGate", () => {
  it("proceeds when every gate passes", async () => {
    const { event, cancels } = mockEvent("refund");
    expect((await new VSLToolGate({ refund: sufficient }).beforeToolCall(event)).type).toBe("proceed");
    expect(cancels).toEqual([]);
  });

  it("denies, cancels the invocation and records the denial by default", async () => {
    const gate = new VSLToolGate({ refund: insufficient });
    const { event, agent, cancels } = mockEvent("refund", { amount: 900 });
    const action = await gate.beforeToolCall(event);
    expect(action).toEqual({ type: "deny", reason: 'Pre-node "budget" insufficient Gamma' });
    expect(cancels).toHaveLength(1);
    expect(cancels[0]?.message).toContain("refund");
    const [denial] = gate.denialsFor(agent);
    expect(denial).toBeInstanceOf(VSLGateDenied);
    expect((denial as VSLGateDenied).denial.identityKey).toBe("refund-agent");
    expect(denial?.toolName).toBe("refund");
    expect(() => gate.throwIfDenied(agent)).toThrow(VSLGateDenied);
  });

  it("keeps an invariant denial's specific type", async () => {
    const gate = new VSLToolGate({ refund: failing });
    const { event, agent } = mockEvent("refund");
    await gate.beforeToolCall(event);
    const denial = gate.denialsFor(agent)[0] as VSLGateDenied;
    expect(denial.denial).toBeInstanceOf(InvariantViolation);
    expect(denial.cause).toBe(denial.denial);
  });

  it("returnToModel denies without cancelling", async () => {
    const gate = new VSLToolGate({ refund: insufficient }, { onDenial: "returnToModel" });
    const { event, agent, cancels } = mockEvent("refund");
    expect((await gate.beforeToolCall(event)).type).toBe("deny");
    expect(cancels).toEqual([]);
    expect(gate.denialsFor(agent)).toHaveLength(1);
  });

  it("lets ungated tools through without running gates", async () => {
    const calls: unknown[] = [];
    const gate = new VSLToolGate({ refund: async (c) => void calls.push(c) });
    expect((await gate.beforeToolCall(mockEvent("lookup_order").event)).type).toBe("proceed");
    expect(calls).toEqual([]);
  });

  it("runs gates in order and stops at the first denial", async () => {
    const order: string[] = [];
    const recording = (name: string, inner: (c: unknown) => Promise<void>) => async (c: unknown) => {
      order.push(name);
      await inner(c);
    };
    await new VSLToolGate({ refund: [recording("cap", failing), recording("budget", sufficient)] }).beforeToolCall(
      mockEvent("refund").event
    );
    expect(order).toEqual(["cap"]);
  });

  it("accepts [name, gate] pairs", async () => {
    const seen: unknown[] = [];
    const gate = new VSLToolGate({ refund: [["refund-cap", async (c: unknown) => void seen.push(c)]] });
    await gate.beforeToolCall(mockEvent("refund", { amount: 5 }).event);
    expect(seen).toEqual([{ amount: 5 }]);
  });

  it("uses a custom candidateInputFn", async () => {
    const seen: unknown[] = [];
    const gate = new VSLToolGate({ refund: async (c) => void seen.push(c) }, { candidateInputFn: (e) => e.toolUse.name });
    await gate.beforeToolCall(mockEvent("refund").event);
    expect(seen).toEqual(["refund"]);
  });

  it("fails closed when a gate throws something other than a denial", async () => {
    const gate = new VSLToolGate({
      refund: async () => {
        throw new Error("monitor down");
      },
    });
    const { event, agent, cancels } = mockEvent("refund");
    expect((await gate.beforeToolCall(event)).type).toBe("deny");
    expect(cancels).toHaveLength(1);
    const [error] = gate.denialsFor(agent);
    expect(error).toBeInstanceOf(VSLGateError);
    expect(error).not.toBeInstanceOf(VSLGateDenied);
    expect((error?.cause as Error).message).toBe("monitor down");
  });

  it("fails closed when candidateInputFn throws", async () => {
    const gate = new VSLToolGate(
      { refund: sufficient },
      {
        candidateInputFn: () => {
          throw new Error("bad");
        },
      }
    );
    expect((await gate.beforeToolCall(mockEvent("refund").event)).type).toBe("deny");
  });

  it("clears an agent's denials when its next invocation starts", async () => {
    const gate = new VSLToolGate({ refund: failing });
    const { event, agent } = mockEvent("refund");
    await gate.beforeToolCall(event);
    expect(gate.denialsFor(agent)).toHaveLength(1);
    gate.beforeInvocation({ agent } as never);
    expect(gate.denialsFor(agent)).toEqual([]);
    expect(() => gate.throwIfDenied(agent)).not.toThrow();
  });

  it("never fails open on its own errors", () => {
    const gate = new VSLToolGate({ refund: sufficient });
    expect(gate.onError).toBe("deny");
    expect(gate.name).toBe("vsl-tool-gate");
    expect([...gate.gatedTools]).toEqual(["refund"]);
  });

  it.each([
    [{ refund: sufficient }, { onDenial: "ignore" as never }],
    [{}, {}],
    [{ refund: [] }, {}],
    [{ refund: ["not-a-gate" as never] }, {}],
    [{ refund: sufficient }, { name: "" }],
  ])("refuses bad configuration %#", (gates, options) => {
    expect(() => new VSLToolGate(gates as never, options)).toThrow();
  });
});

describe("toolArguments", () => {
  it("copies object input and gives {} otherwise", () => {
    const input = { amount: 1 };
    const copy = toolArguments({ toolUse: { name: "t", toolUseId: "1", input } });
    expect(copy).toEqual(input);
    expect(copy).not.toBe(input);
    expect(toolArguments({ toolUse: { name: "t", toolUseId: "1", input: null } })).toEqual({});
    expect(toolArguments({ toolUse: { name: "t", toolUseId: "1", input: [1, 2] } })).toEqual({});
    expect(toolArguments({ toolUse: { name: "t", toolUseId: "1", input: "x" } })).toEqual({});
  });
});
