import { describe, expect, it } from "vite-plus/test";
import { keepPicks, nextTicks } from "./review-ticks.ts";

describe("which missing rows are ticked after the review loads again", () => {
  it("ticks everything that is missing the first time", () => {
    expect(nextTicks(null, new Set(), ["R1", "R2"])).toEqual(new Set(["R1", "R2"]));
  });

  it("keeps a row the person unticked, even after another section was added and the review reloaded", () => {
    const before = ["hot-tub", "cleaning"];
    const ticked = new Set(["cleaning"]); // the hot tub line was unticked as a possible duplicate
    expect(nextTicks(new Set(before), ticked, ["hot-tub", "cleaning"])).toEqual(new Set(["cleaning"]));
  });

  it("drops rows that are no longer missing and ticks rows that have just turned up missing", () => {
    const ticked = new Set(["a", "b"]);
    expect(nextTicks(new Set(["a", "b"]), ticked, ["b", "c"])).toEqual(new Set(["b", "c"]));
  });

  it("starts only the rows it is told to tick, but keeps a tick the person gave another row", () => {
    // "uncat" has no category yet, so it starts unticked; "cleaning" does
    const rows = ["cleaning", "uncat"];
    expect(nextTicks(null, new Set(), rows, ["cleaning"])).toEqual(new Set(["cleaning"]));
    expect(nextTicks(new Set(rows), new Set(["uncat"]), rows, ["cleaning"])).toEqual(new Set(["uncat"]));
  });

  it("does not tick a row that was unticked and then came back missing in a later review", () => {
    // unticked row stays unticked while it stays missing; once it is recorded it leaves, so it is new if it returns
    expect(nextTicks(new Set(["a"]), new Set(), ["a"])).toEqual(new Set());
    expect(nextTicks(new Set(), new Set(), ["a"])).toEqual(new Set(["a"]));
  });
});

describe("category picks across a reload", () => {
  it("keeps the picks for rows that are still missing and forgets the rest", () => {
    expect(keepPicks({ a: 3, b: 4 }, ["b", "c"])).toEqual({ b: 4 });
  });
});
