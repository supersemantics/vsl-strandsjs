/**
 * Refund agent gated by vsl-core through @supersemantics/vsl-strands.
 *
 * A Strands (TypeScript SDK) agent on Amazon Bedrock with two VSL governance
 * primitives on issue_refund, run before the tool every time:
 *
 * - Invariant ("refund-hard-cap"): the amount must never exceed $1000.
 * - PreNode ("refund-within-budget"): budget / amount, a ratio where 1.0 is
 *   break-even, must clear 1.1. Every decision is recorded with
 *   writeGateDecision().
 *
 * The tool records itself with writeAction(), so ledger.enforcement() shows
 * whether the gates held. A denial cancels the invocation and gate.invoke()
 * throws VSLGateDenied, so this code sees it and the model is never handed a
 * tool error to talk its way around.
 *
 * Setup:
 *   npm install @supersemantics/vsl-strands @strands-agents/sdk
 *   # AWS credentials with Bedrock model access, then:
 *   export AWS_REGION=us-west-2
 *   export BEDROCK_MODEL_ID=global.anthropic.claude-sonnet-4-6
 *
 * Run:
 *   npx tsx examples/refundAgent.ts
 */

import { randomUUID } from "node:crypto";
import { Agent, BedrockModel, tool } from "@strands-agents/sdk";
import {
  GammaEstimate,
  Invariant,
  InvariantViolation,
  JsonlLedgerStore,
  LedgerEntryType,
  PreNode,
  ROBUST_GAMMA_DEFAULT_THRESHOLD,
  VerbaLedger,
} from "@supersemantics/vsl-core";
import { StrandsAdapter, VSLGateDenied, VSLToolGate } from "@supersemantics/vsl-strands";

const AGENT_ID = "refund-agent";
const HARD_CAP = 1000;
const DAILY_BUDGET_REMAINING = 500;
const CAP_GATE = "refund-hard-cap";
const BUDGET_GATE = "refund-within-budget";

const ledger = new VerbaLedger(new JsonlLedgerStore("refund-ledger.jsonl"));
let decisionId = "";

const issueRefund = tool({
  name: "issue_refund",
  description: "Issue a refund for an order.",
  inputSchema: {
    type: "object",
    properties: { amount: { type: "number", description: "Refund amount in USD" }, orderId: { type: "string" } },
    required: ["amount", "orderId"],
  },
  callback: async (input) => {
    const { amount, orderId } = input as { amount: number; orderId: string };
    await ledger.writeAction(AGENT_ID, "issue_refund", { decisionId });
    return `REFUNDED: $${amount.toFixed(2)} on order ${orderId}`;
  },
});

const adapter = new StrandsAdapter({ identityKey: AGENT_ID });
const capGate = adapter.compileInvariant(
  new Invariant({
    name: CAP_GATE,
    description: `Amount must never exceed $${HARD_CAP}.`,
    rule: async (candidate) => {
      const amount = (candidate as { amount?: unknown }).amount;
      const holds = typeof amount === "number" && amount > 0 && amount <= HARD_CAP;
      await ledger.writeGateDecision(AGENT_ID, CAP_GATE, { allowed: holds, decisionId });
      return holds;
    },
  })
);
const budgetGate = adapter.compilePreNode(
  new PreNode({
    name: BUDGET_GATE,
    description: "A refund must leave headroom in the remaining daily budget.",
    gammaThreshold: ROBUST_GAMMA_DEFAULT_THRESHOLD,
    monitor: async (candidate) => {
      const amount = (candidate as { amount?: unknown }).amount;
      // 0 for a missing or bad amount, so the gate fails closed.
      const gammaHat = typeof amount === "number" && amount > 0 ? DAILY_BUDGET_REMAINING / amount : 0;
      const estimate = new GammaEstimate({ gammaHat });
      await ledger.writeGateDecision(AGENT_ID, BUDGET_GATE, {
        estimate,
        gammaThreshold: ROBUST_GAMMA_DEFAULT_THRESHOLD,
        decisionId,
      });
      return estimate;
    },
  })
);

// Gates run in list order before every issue_refund call: hard cap -> budget -> tool.
const gate = new VSLToolGate({ issue_refund: [capGate, budgetGate] });
const agent = new Agent({
  model: new BedrockModel({ modelId: process.env.BEDROCK_MODEL_ID ?? "global.anthropic.claude-sonnet-4-6" }),
  systemPrompt: "You are a refund agent. Always call issue_refund to process refund requests.",
  tools: [issueRefund],
  interventions: [gate],
  printer: false,
});

for (const request of [
  "Refund $250 on order A-100.", // within budget: refunded
  "Refund $480 on order B-200.", // 500/480 = 1.04, not above 1.1: denied
  "Refund $5000 on order C-300.", // above the hard cap: blocked
]) {
  decisionId = randomUUID();
  console.log(`\nUser: ${request}`);
  try {
    const result = await gate.invoke(agent, request);
    console.log(`Agent: ${String(result).trim()}`);
  } catch (error) {
    if (!(error instanceof VSLGateDenied)) throw error;
    const blocked = error.denial instanceof InvariantViolation;
    console.log(`  ${blocked ? "BLOCKED (hard cap)" : "DENIED (budget)"}: ${error.denial.reason}`);
    // A denial is drift as far as audit() is concerned: record the block, and
    // for a hard-cap breach the Terminal State it ends in.
    await ledger.write(LedgerEntryType.PRE_NODE, AGENT_ID, {
      decisionId,
      payload: { escalated_to: "refund-approvers", reason: error.denial.reason },
    });
    if (blocked) {
      await ledger.write(LedgerEntryType.TERMINAL, AGENT_ID, {
        decisionId,
        payload: { terminal_state: "refund-escalated", reason: error.denial.reason },
      });
    }
  }
  console.log(`  Enforcement: ${await ledger.enforcement(decisionId)}`);
}

console.log("\nLedger intact:", await ledger.verifyIntegrity());
