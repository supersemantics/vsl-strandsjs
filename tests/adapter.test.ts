import { describe, expect, it } from "vitest";
import {
  AutomationDeniedException,
  Fallback,
  GammaEstimate,
  Invariant,
  InvariantViolation,
  PreNode,
  TerminalState,
} from "@supersemantics/vsl-core";
import { StrandsAdapter, VSL_GOVERNANCE_WARNING_NAME } from "../src/adapter.js";

const monitor = async (_: unknown) => new GammaEstimate({ gammaHat: 2.0 });

async function governanceWarnings(fn: () => void): Promise<string[]> {
  const captured: string[] = [];
  const handler = (warning: Error) => {
    if (warning.name === VSL_GOVERNANCE_WARNING_NAME) captured.push(warning.message);
  };
  process.on("warning", handler);
  fn();
  await new Promise((resolve) => setImmediate(resolve));
  process.off("warning", handler);
  return captured;
}

describe("StrandsAdapter", () => {
  it("records its identityKey on denials", async () => {
    const adapter = new StrandsAdapter({ identityKey: "refund-agent" });
    const gate = adapter.compilePreNode(
      new PreNode({ name: "p", description: "d", monitor: async () => new GammaEstimate({ gammaHat: 0.5 }) })
    );
    const error = await gate({}).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(AutomationDeniedException);
    expect((error as AutomationDeniedException).identityKey).toBe("refund-agent");
  });

  it("names the terminal state on an invariant denial", async () => {
    const gate = new StrandsAdapter().compileInvariant(
      new Invariant({
        name: "cap",
        description: "d",
        rule: async () => false,
        onViolation: new TerminalState({ name: "Refund Blocked", description: "d" }),
      })
    );
    const error = (await gate({}).catch((e: unknown) => e)) as InvariantViolation;
    expect(error).toBeInstanceOf(InvariantViolation);
    expect(error.terminalStateName).toBe("Refund Blocked");
    expect(error.reason).toContain("Refund Blocked");
  });

  it.each(["false", "yes", 1, 0, null])("throws when a rule answers %j instead of true or false", async (answer) => {
    const rule = (async () => answer) as unknown as () => Promise<boolean>;
    const gate = new StrandsAdapter().compileInvariant(new Invariant({ name: "cap", description: "d", rule }));
    await expect(gate({})).rejects.toBeInstanceOf(TypeError);
  });

  it("refuses an empty identityKey", () => {
    expect(() => new StrandsAdapter({ identityKey: "" })).toThrow();
  });

  it("warns only for a Fallback that asks for retries", async () => {
    const adapter = new StrandsAdapter();
    const retrying = await governanceWarnings(() =>
      adapter.compilePreNode(new PreNode({ name: "p", description: "d", monitor, fallback: new Fallback({ maxRetries: 5 }) }))
    );
    expect(retrying.some((m) => m.includes("does not consume"))).toBe(true);

    const quiet = await governanceWarnings(() => {
      adapter.compilePreNode(new PreNode({ name: "p", description: "d", monitor }));
      adapter.compilePreNode(
        new PreNode({ name: "p", description: "d", monitor, fallback: new Fallback({ onFailure: "AUTOMATION_DENIED", maxRetries: 0 }) })
      );
      adapter.compileInvariant(new Invariant({ name: "i", description: "d", rule: async () => true }));
    });
    expect(quiet).toEqual([]);
  });
});
