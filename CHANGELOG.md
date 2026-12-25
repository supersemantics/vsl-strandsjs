# Changelog

What changed in each release, and why. Newest first.

## 0.1.0 (unreleased): first version

**Added:** `StrandsAdapter`, a vsl-core `VSLAdapter` that passes `runConformanceSuite`, and
`VSLToolGate`, a Strands TypeScript SDK intervention handler that runs compiled gates before named
tools, with `onDenial: "abort" | "returnToModel"`, `gate.invoke()`, `throwIfDenied()` and
`denialsFor()`.

**vsl-core 0.4 (JavaScript):** a rule must return `true` or `false`, checked with vsl-core's own
`requireBoolean`. Anything else, such as the text `"false"` or `null`, is a gate error: the tool does
not run. Requires `@supersemantics/vsl-core` `^0.4.0`, the version that agrees with Python's 0.6.

**Different from the Python vsl-strands, and why:** the Python adapter aborts by raising from the
hook. In `@strands-agents/sdk` 1.29.0 a throwing hook or intervention is not safe: the agent drains
its event loop before rethrowing, drops further hook errors, and in a scripted run the guarded tool
ran. So `VSLToolGate` never throws inside Strands. It returns `deny` (the tool never runs), calls
`agent.cancel()` (the model is not called again), and hands the denial to the caller afterwards.
`onError` is `"deny"`. `tests/strandsBehaviour.test.ts` pins the SDK behaviour; if a release fixes
it, that test fails.

Tested against `@strands-agents/sdk` 1.29.0 and `@supersemantics/vsl-core` 0.4.0 on Node 22.
