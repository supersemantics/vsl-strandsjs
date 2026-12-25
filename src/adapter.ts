/**
 * StrandsAdapter: a VSLAdapter conformant with vsl-core's conformance
 * contract, intended for use with the Strands Agents TypeScript SDK
 * (@strands-agents/sdk).
 *
 * Strands awaits an intervention handler's beforeToolCall() before any tool
 * side effect fires. VSLToolGate (see integration.ts) uses that hook to call
 * compiled gates, preserving F1 pre-commitment.
 *
 * This module is framework-agnostic -- it never imports @strands-agents/sdk.
 * The compiled gate it returns is the same async callable vsl-core's own
 * PlainJsReferenceAdapter produces. TypeScript sibling of vsl_strands/adapter.py.
 */

import {
  AutomationDeniedException,
  CompiledGate,
  Fallback,
  Invariant,
  InvariantViolation,
  PreNode,
  VSLAdapter,
  requireBoolean,
} from "@supersemantics/vsl-core";

const DEFAULT_FALLBACK = new Fallback();

/**
 * Name of the process warning this package emits (Node's equivalent of
 * Python's warnings.warn()), filterable by `warning.name`.
 */
export const VSL_GOVERNANCE_WARNING_NAME = "VSLGovernanceWarning";

/**
 * True when a non-default Fallback asks for behaviour VSLToolGate doesn't
 * give. One that denies at once (AUTOMATION_DENIED, or no retries) is exactly
 * what VSLToolGate does, so it needs no warning.
 */
function asksForRetries(fallback: Fallback): boolean {
  if (fallback.equals(DEFAULT_FALLBACK)) return false;
  return fallback.onFailure !== "AUTOMATION_DENIED" && fallback.maxRetries > 0;
}

export interface StrandsAdapterOptions {
  /**
   * Recorded on every denial this adapter's gates raise; pass the agent's own
   * identity so a denial says which agent it stopped. Default "vsl-strands".
   */
  identityKey?: string;
}

export class StrandsAdapter implements VSLAdapter {
  readonly identityKey: string;

  constructor(options: StrandsAdapterOptions = {}) {
    const identityKey = options.identityKey ?? "vsl-strands";
    if (!identityKey) throw new Error("identityKey must be a non-empty string.");
    this.identityKey = identityKey;
  }

  compilePreNode(preNode: PreNode): CompiledGate {
    if (asksForRetries(preNode.fallback)) {
      process.emitWarning(
        `PreNode "${preNode.name}" sets a Fallback that asks for retries, but VSLToolGate does not consume ` +
          `Fallback -- a denial is acted on once, immediately, with no retry loop. Implement retry behavior ` +
          `yourself around the compiled gate if needed.`,
        { type: VSL_GOVERNANCE_WARNING_NAME }
      );
    }
    const identityKey = this.identityKey;
    return async (candidateInput: unknown): Promise<void> => {
      const estimate = await preNode.monitor(candidateInput);
      if (!estimate.sufficient(preNode.gammaThreshold)) {
        throw new AutomationDeniedException({
          reason: `Pre-node "${preNode.name}" insufficient Gamma`,
          identityKey,
        });
      }
    };
  }

  compileInvariant(invariant: Invariant): CompiledGate {
    const identityKey = this.identityKey;
    return async (candidateInput: unknown): Promise<void> => {
      const holds = requireBoolean(await invariant.rule(candidateInput), `Invariant "${invariant.name}" rule`);
      if (!holds) {
        let reason = `Invariant "${invariant.name}" violated`;
        const terminalStateName = invariant.onViolation !== null ? invariant.onViolation.name : null;
        if (terminalStateName !== null) {
          reason += ` -- entering terminal state "${terminalStateName}"`;
        }
        throw new InvariantViolation({
          reason,
          identityKey,
          invariantName: invariant.name,
          terminalStateName,
        });
      }
    };
  }
}
