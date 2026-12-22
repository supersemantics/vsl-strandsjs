import { describe, expect, it } from "vitest";
import { runConformanceSuite } from "@supersemantics/vsl-core";
import { StrandsAdapter } from "../src/adapter.js";

describe("StrandsAdapter", () => {
  it("is fully conformant -- runConformanceSuite returns no failures", async () => {
    const failures = await runConformanceSuite(new StrandsAdapter());
    expect(failures).toEqual([]);
  });
});
