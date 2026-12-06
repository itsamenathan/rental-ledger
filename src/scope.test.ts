import { describe, expect, it } from "vite-plus/test";
import { scopePath } from "./scope.ts";

describe("scopePath", () => {
  it("puts property pages under the property and leaves the portfolio's own pages alone", () => {
    expect(scopePath("harbor-view", "/")).toBe("/harbor-view");
    expect(scopePath("harbor-view", "/transactions?q=x")).toBe("/harbor-view/transactions?q=x");
    for (const to of ["/settings", "/settings/people", "/help", "/help#stripe"])
      expect(scopePath("harbor-view", to)).toBe(to);
    // only the whole first segment counts
    expect(scopePath("harbor-view", "/helpers")).toBe("/harbor-view/helpers");
  });
});
