# @supersemantics/vsl-strands

A [Strands Agents TypeScript SDK](https://strandsagents.com/) (`@strands-agents/sdk`) adapter for [vsl-core](https://github.com/supersemantics/VSL-Core) (`@supersemantics/vsl-core`): implements `VSLAdapter` and provides `VSLToolGate`, a Strands intervention handler that gates tool calls an `Agent` makes before they fire. The TypeScript sibling of [vsl-strands](https://github.com/supersemantics/vsl-strands) (Python).

Requires `@supersemantics/vsl-core` 0.4 and `@strands-agents/sdk` 1.29 or later (a peer dependency), on Node 20 or later.

Is:

- A `VSLAdapter` implementation (`StrandsAdapter`) that passes `runConformanceSuite` with an empty result.
- `VSLToolGate`, an `InterventionHandler` whose `beforeToolCall()` awaits the compiled gates before the tool runs, so each gate completes strictly before the guarded tool's side effect (F1 pre-commitment).

Is not:

- A replacement for vsl-core: the constructs, the ledger and the governance vocabulary live there.
- Automatic interception. `VSLToolGate` must be passed in `interventions: [...]` when creating an `Agent`.

## Install

```bash
npm install @supersemantics/vsl-strands @strands-agents/sdk
```

## Usage

```typescript
import { Agent, tool } from "@strands-agents/sdk";
import { GammaEstimate, PreNode, ROBUST_GAMMA_DEFAULT_THRESHOLD } from "@supersemantics/vsl-core";
import { StrandsAdapter, VSLGateDenied, VSLToolGate } from "@supersemantics/vsl-strands";

const issueRefund = tool({
  name: "issue_refund",
  description: "Issue a refund.",
  inputSchema: { type: "object", properties: { amount: { type: "number" } }, required: ["amount"] },
  callback: (input) => `Refunded ${(input as { amount: number }).amount}`,
});

const refundGate = new StrandsAdapter({ identityKey: "refund-agent" }).compilePreNode(
  new PreNode({
    name: "refund-within-policy",
    description: "Refunds must stay comfortably inside the policy limit.",
    gammaThreshold: ROBUST_GAMMA_DEFAULT_THRESHOLD,
    // A ratio where 1.0 is break-even; 0 for a missing amount, so the gate fails closed.
    monitor: async (candidate) => {
      const amount = Number((candidate as { amount?: unknown }).amount ?? 0);
      return new GammaEstimate({ gammaHat: amount > 0 ? 500 / amount : 0 });
    },
  })
);

const gate = new VSLToolGate({ issue_refund: refundGate });
const agent = new Agent({ tools: [issueRefund], interventions: [gate] });

try {
  const result = await gate.invoke(agent, "Refund 900 to order 1234");
} catch (error) {
  if (error instanceof VSLGateDenied) console.log(`Refund denied before it ran: ${error.denial.reason}`);
  else throw error;
}
```

`compileInvariant` works the same way with an `Invariant`; its denial carries the more specific `InvariantViolation` as `error.denial`.

`VSLToolGate` takes an object from tool name to gates. Tools not in it pass through ungated. A tool can have one gate or a list; they run in list order and the first denial wins:

```typescript
new VSLToolGate({ issue_refund: [capGate, budgetGate], email_customer: recipientGate });
```

## How a denial reaches your code

### Why a denial is never thrown inside Strands

The Python adapter aborts a run by raising from the hook. In the TypeScript SDK (1.29.0) that is not safe. When a hook or intervention throws, the agent rethrows to the caller only after draining its event loop for cleanup, and the drain logs and drops further hook errors. In a scripted run, the model was called again, the throwing gate ran again, its error was dropped, and the tool **ran**, while the caller still got the error. `tests/strandsBehaviour.test.ts` pins this.

So `VSLToolGate` always answers inside Strands with a `deny`, which Strands guarantees: the tool is cancelled and never runs. A plain `deny` on its own isn't enough either: the model is told "DENIED: ..." and the run carries on, so your code never learns about it (also pinned).

### `onDenial: "abort"` (default)

On a denial `VSLToolGate` returns `deny`, calls `agent.cancel()` so the model is not called again, and keeps the denial. The invocation resolves with `stopReason: "cancelled"`. Then:

- `gate.invoke(agent, args, options)` runs `agent.invoke()` and throws the denial as `VSLGateDenied`, or
- after your own `agent.invoke()` or `agent.stream()`, call `gate.throwIfDenied(agent)`, or read `gate.denialsFor(agent)`.

`error.denial` is the gate's `AutomationDeniedException` or `InvariantViolation` (also `error.cause`), and `error.toolName` is the tool that did not run. Each new invocation of the agent clears its old denials, and the agent can be used again.

### `onDenial: "returnToModel"`

Only the `deny`: the model gets the denial reason as a tool error and the run continues. The tool still never runs, and the denial is still kept on the gate for `denialsFor(agent)`.

### Gate errors

A gate that fails for another reason (a monitor that throws something other than a denial) is handled the same way, as `VSLGateError` (`VSLGateDenied` extends it). `onError` is `"deny"`, so even an unexpected error inside `VSLToolGate` itself fails closed, never open.

## What else in the turn runs

When the model asks for several tools in one turn, each gated tool's gates still run before that tool. After an abort, tools that come after the denied one in the turn don't run. Tools that come before it, or that already started, do (`tests/realAgent.test.ts` pins both orders).

## How it works in Strands

- `event.toolUse.name`: the tool being called.
- `event.toolUse.input`: the arguments. `toolArguments(event)` returns a shallow copy, or `{}` if it isn't an object, and is the default `candidateInputFn`.
- Interventions run in registration order, after the agent's own hooks, so a hook that rewrites `toolUse` runs before the gate and the gate sees what the tool will get. Register `VSLToolGate` after any intervention that returns `transform` on tool calls, for the same reason.

## Governance specs

vsl-core's `vsl-governance.yaml` (`python -m vsl_core.spec generate --target typescript`) generates gate code for `@supersemantics/vsl-core`. Pass a decision point's gates to `VSLToolGate` under the tool's name, as a list or as `[name, gate]` pairs.

## Writing gate values honestly

vsl-core never measures Gamma: your monitor computes `gammaHat` and the gate only compares it, passing when it is strictly above `max(threshold, 1 + deltaEstimationError)`. Build it as a ratio where 1.0 is break-even, return 0 when the input is missing, never pass a raw 0–1 confidence or one the model supplies, and keep thresholds above 1.0 (`ROBUST_GAMMA_HIGH_STAKES_THRESHOLD`, 1.2, for payments, medical and legal actions). For a rule that must never be broken, use an `Invariant`.

`VSLToolGate` doesn't consume a PreNode's `Fallback`: a denial is acted on once, immediately. `compilePreNode` emits a `VSLGovernanceWarning` when a `Fallback` asks for retries.

## Recording decisions: the ledger doesn't write itself

Nothing in this package writes to a `VerbaLedger` (vsl-core's conformance contract). Record each gate's decision from its monitor or rule with `writeGateDecision()`, and the tool call with `writeAction()` under the same `decisionId`; `ledger.enforcement(decisionId)` then returns `BEFORE_ACTION`, `AFTER_ACTION` or `NOT_OBSERVED`. After a denial, record the block (`PRE_NODE`) and, for an Invariant, the `TERMINAL` entry it ends in, as `examples/refundAgent.ts` does.

## Example

`examples/refundAgent.ts` runs a Bedrock-backed refund agent with a hard-cap Invariant and a budget PreNode on `issue_refund`, three requests (allowed, denied, blocked), and prints each decision's enforcement and the ledger's integrity.

## Tests

```bash
npm install
npm test
```

If npm stops with `Cannot read properties of null (reading 'edgesOut')` (seen with npm 10.9 while resolving vitest's optional peers), run `npm install --legacy-peer-deps`.

The tests need no AWS credentials: they drive a real Strands `Agent` with a scripted model.

## License

Apache License 2.0. See [LICENSE](https://github.com/supersemantics/vsl-strandsjs/blob/HEAD/LICENSE).
