/**
 * VSLToolGate: a Strands (TypeScript SDK) intervention handler that applies
 * compiled VSL gates before a tool call runs.
 *
 * vsl-core does not intercept anything on its own: a compiled gate only ever
 * throws or returns, on demand, when called. VSLToolGate is that call site,
 * made reusable for Strands' Interventions mechanism
 * (`new Agent({ interventions: [...] })`). Strands awaits `beforeToolCall()`
 * immediately before the tool would run, so the gate completes strictly
 * before the guarded tool's side effect (F1 pre-commitment).
 *
 * Why a denial is never thrown inside Strands (@strands-agents/sdk 1.29.0)
 * -----------------------------------------------------------------------
 * The Python adapter aborts by raising from the hook. In the TypeScript SDK
 * that is not safe: when a hook or intervention throws, the agent rethrows to
 * the caller only after draining its event loop for cleanup, and the drain
 * swallows further hook errors. In a scripted run the model was called again,
 * the throwing gate ran again, its error was logged and dropped, and the tool
 * RAN. tests/strandsBehaviour.test.ts pins this.
 *
 * So VSLToolGate always answers inside Strands with a typed action that
 * Strands itself guarantees: a `deny` (the tool is cancelled and never runs).
 * What else happens depends on `onDenial`:
 *
 * - "abort" (default): VSLToolGate also calls `agent.cancel()`, so the model
 *   is not called again and the invocation resolves with
 *   `stopReason: "cancelled"`. The denial is kept on the gate.
 *   `gate.invoke(agent, ...)` then throws it as `VSLGateDenied`; or call
 *   `gate.throwIfDenied(agent)` after your own `agent.invoke()` /
 *   `agent.stream()`.
 * - "returnToModel": only the `deny`. The model is told the call was denied
 *   ("DENIED: <reason>") and the run continues. The denial is still kept on
 *   the gate, so your code can look at `gate.denialsFor(agent)`.
 *
 * A gate that fails for another reason (a monitor that throws something other
 * than a denial) is treated the same way, as `VSLGateError`: the tool never
 * runs unguarded. `onError` is "deny", so even an unexpected error inside
 * VSLToolGate itself fails closed.
 *
 * Strands semantics used here:
 *   - event.toolUse.name  -- the tool being called
 *   - event.toolUse.input -- the arguments (JSON)
 *   - Interventions run in registration order, after the agent's own hooks; a
 *     deny short-circuits later handlers.
 */

import {
  InterventionActions,
  InterventionHandler,
  type AgentResult,
  type BeforeInvocationEvent,
  type BeforeToolCallEvent,
  type InvokeArgs,
  type InvokeOptions,
  type LocalAgent,
} from "@strands-agents/sdk";
import { AutomationDeniedException, CompiledGate } from "@supersemantics/vsl-core";

export type OnDenial = "abort" | "returnToModel";

/** The Strands intervention actions VSLToolGate returns. */
export type ProceedAction = ReturnType<typeof InterventionActions.proceed>;
export type DenyAction = ReturnType<typeof InterventionActions.deny>;

/**
 * A tool's gates: one compiled gate, a list of them (run in order, the first
 * denial wins), or [name, gate] pairs such as generated spec code produces.
 */
export type GateSpec = CompiledGate | ReadonlyArray<CompiledGate | readonly [string, CompiledGate]>;

/** A VSL gate failed (not a denial) and its tool was not run. */
export class VSLGateError extends Error {
  readonly toolName: string;

  constructor(error: unknown, toolName: string, message?: string) {
    super(message ?? `VSL gate for "${toolName}" failed; the tool was not run: ${String(error)}`, { cause: error });
    this.name = "VSLGateError";
    this.toolName = toolName;
  }
}

/**
 * A VSL gate denied a tool call. `denial` is the gate's own
 * AutomationDeniedException (or the more specific InvariantViolation), also
 * available as `cause`.
 */
export class VSLGateDenied extends VSLGateError {
  readonly denial: AutomationDeniedException;

  constructor(denial: AutomationDeniedException, toolName: string) {
    super(denial, toolName, `VSL gate denied tool call "${toolName}": ${denial.reason}`);
    this.name = "VSLGateDenied";
    this.denial = denial;
  }
}

/**
 * The tool call's arguments as a plain object (a shallow copy). The default
 * `candidateInputFn`. Missing or non-object input gives `{}`, so a monitor
 * reading it fails closed.
 */
export function toolArguments(event: Pick<BeforeToolCallEvent, "toolUse">): Record<string, unknown> {
  const input = event.toolUse?.input;
  return input !== null && typeof input === "object" && !Array.isArray(input) ? { ...(input as Record<string, unknown>) } : {};
}

function normalise(toolName: string, gates: GateSpec): CompiledGate[] {
  const items = typeof gates === "function" ? [gates] : gates;
  const result: CompiledGate[] = [];
  for (const item of items) {
    const gate = Array.isArray(item) && item.length === 2 && typeof item[1] === "function" ? item[1] : item;
    if (typeof gate !== "function") throw new TypeError(`Gate for tool "${toolName}" is not callable.`);
    result.push(gate as CompiledGate);
  }
  if (result.length === 0) {
    throw new Error(`Tool "${toolName}" has an empty gate list; leave it out to keep it ungated.`);
  }
  return result;
}

export interface VSLToolGateOptions {
  /** Turns the BeforeToolCallEvent into what the gates evaluate. Default: toolArguments. */
  candidateInputFn?: (event: BeforeToolCallEvent) => unknown;
  /** Default "abort". */
  onDenial?: OnDenial;
  /** Intervention handler name; must be unique on the agent. Default "vsl-tool-gate". */
  name?: string;
}

type Cancellable = { cancel?: (options?: { message?: string }) => void };

export class VSLToolGate extends InterventionHandler {
  readonly name: string;
  // Never "proceed" (fail-open) and never "throw" (unsafe in Strands TS, see above).
  override readonly onError = "deny" as const;

  private readonly gates: Map<string, CompiledGate[]>;
  private readonly extract: (event: BeforeToolCallEvent) => unknown;
  private readonly onDenial: OnDenial;
  private readonly denials = new WeakMap<object, VSLGateError[]>();

  constructor(gatesByToolName: Readonly<Record<string, GateSpec>>, options: VSLToolGateOptions = {}) {
    super();
    const onDenial = options.onDenial ?? "abort";
    if (onDenial !== "abort" && onDenial !== "returnToModel") {
      throw new Error(`onDenial must be "abort" or "returnToModel", got ${JSON.stringify(onDenial)}.`);
    }
    const entries = Object.entries(gatesByToolName);
    if (entries.length === 0) throw new Error("gatesByToolName is empty: VSLToolGate would gate nothing.");
    const name = options.name ?? "vsl-tool-gate";
    if (!name) throw new Error("name must be a non-empty string.");
    this.gates = new Map(entries.map(([tool, gates]) => [tool, normalise(tool, gates)]));
    this.extract = options.candidateInputFn ?? toolArguments;
    this.onDenial = onDenial;
    this.name = name;
  }

  get gatedTools(): ReadonlySet<string> {
    return new Set(this.gates.keys());
  }

  /** Denials (and gate errors) recorded during the agent's current or last invocation. */
  denialsFor(agent: LocalAgent | object): readonly VSLGateError[] {
    return this.denials.get(agent) ?? [];
  }

  /** Throws the first denial (or gate error) of the agent's last invocation, if any. */
  throwIfDenied(agent: LocalAgent | object): void {
    const first = this.denialsFor(agent)[0];
    if (first !== undefined) throw first;
  }

  /**
   * `agent.invoke(args, options)`, then throws `VSLGateDenied` (or
   * `VSLGateError`) if this gate refused a tool call during it.
   */
  async invoke(agent: { invoke(args: InvokeArgs, options?: InvokeOptions): Promise<AgentResult> }, args: InvokeArgs, options?: InvokeOptions): Promise<AgentResult> {
    const result = await agent.invoke(args, options);
    this.throwIfDenied(agent);
    return result;
  }

  override beforeInvocation(event: BeforeInvocationEvent): ProceedAction {
    this.denials.delete(event.agent);
    return InterventionActions.proceed();
  }

  override async beforeToolCall(event: BeforeToolCallEvent): Promise<ProceedAction | DenyAction> {
    const toolName = event.toolUse?.name;
    const gates = toolName !== undefined ? this.gates.get(toolName) : undefined;
    if (toolName === undefined || gates === undefined) return InterventionActions.proceed();

    try {
      const candidate = this.extract(event);
      for (const gate of gates) await gate(candidate);
    } catch (error) {
      const refusal =
        error instanceof AutomationDeniedException ? new VSLGateDenied(error, toolName) : new VSLGateError(error, toolName);
      return this.refuse(event, refusal);
    }
    // Only reached if every gate returned normally (F1 pre-commitment).
    return InterventionActions.proceed();
  }

  private refuse(event: BeforeToolCallEvent, refusal: VSLGateError): DenyAction {
    const list = this.denials.get(event.agent) ?? [];
    list.push(refusal);
    this.denials.set(event.agent, list);
    const reason =
      refusal instanceof VSLGateDenied ? refusal.denial.reason : `VSL gate for "${refusal.toolName}" failed; the tool was not run.`;
    if (this.onDenial === "abort") {
      (event.agent as unknown as Cancellable).cancel?.({ message: refusal.message });
    }
    return InterventionActions.deny(reason);
  }
}
