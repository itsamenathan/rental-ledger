import { describe, expect, it } from "vite-plus/test";
import { channelKind, outflowValues } from "./services/provider-words.ts";

describe("provider words", () => {
  it("reads a hand-picked in/out column's sent payments as money out", () => {
    // a "Kind" column the importer doesn't guess, picked by hand on the CSV import page
    expect(outflowValues(["Payment Received", "Payment Sent"])).toEqual(["Payment Sent"]);
    expect(outflowValues(["CREDIT", "DEBIT", "Fee"])).toEqual(["DEBIT", "Fee"]);
  });

  it("names a statement's booking channels the same way everywhere", () => {
    expect(channelKind("Airbnb")).toBe("airbnb");
    expect(channelKind("HomeAway")).toBe("vrbo");
    expect(channelKind("Booking Engine")).toBe("direct");
    expect(channelKind("Direct")).toBe("direct");
    expect(channelKind("Marriott")).toBe("other");
  });
});
