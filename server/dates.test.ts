import { afterEach, describe, expect, it } from "vite-plus/test";
import { localMonth, localToday } from "./dates.ts";

const tz = process.env.TZ;
afterEach(() => {
  if (tz === undefined) delete process.env.TZ;
  else process.env.TZ = tz;
});

describe("local today", () => {
  it("is the owner's calendar day, not UTC's", () => {
    // 6 pm on the 20th in Colorado is already the 21st in UTC
    const evening = new Date("2026-04-21T00:30:00Z");
    process.env.TZ = "America/Denver";
    expect(localToday(evening)).toBe("2026-04-20");
    expect(localMonth(new Date("2026-05-01T03:00:00Z"))).toBe("2026-04");
    process.env.TZ = "UTC";
    expect(localToday(evening)).toBe("2026-04-21");
  });
});
