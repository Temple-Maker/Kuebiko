import { describe, expect, it } from "vitest";
import { LIST_FIELDS } from "@/lib/agent/tools";

describe("form field scanner", () => {
  // It runs inside the remote browser via evaluate_js, so a typo only shows up at runtime. Parse it here.
  it("is valid JavaScript", () => expect(() => new Function(`return ${LIST_FIELDS}`)).not.toThrow());
});
