# Changelog

What changed in each release, and why. Newest first.

## 0.1.0 (unreleased): first version

**Added:** `StrandsAdapter`, a vsl-core `VSLAdapter` that passes `runConformanceSuite`, and
`VSLToolGate`, a Strands TypeScript SDK intervention handler that runs compiled gates before named
tools, with `onDenial: "abort" | "returnToModel"`, `gate.invoke()`, `throwIfDenied()` and
`denialsFor()`.

**Different from the Python vsl-strands, and why:** the Python adapter aborts by raising from the
hook. In `@strands-agents/sdk` 1.29.0 a throwing hook or intervention is not safe: the agent drains
its event loop before rethrowing, drops further hook errors, and in a scripted run the guarded tool
ran. So `VSLToolGate` never throws inside Strands. It returns `deny` (the tool never runs), calls
`agent.cancel()` (the model is not called again), and hands the denial to the caller afterwards.
`onError` is `"deny"`. `tests/strandsBehaviour.test.ts` pins the SDK behaviour; if a release fixes
it, that test fails.

Tested against `@strands-agents/sdk` 1.29.0 and `@supersemantics/vsl-core` 0.3.1 on Node 22.
