import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";

process.env.DATA_DIR = mkdtempSync(join(tmpdir(), "rental-test-"));

const download = vi.hoisted(() => vi.fn(async () => "BEGIN:VCALENDAR\r\nEND:VCALENDAR\r\n"));
vi.mock("./services/safe-download.ts", async (original) => ({
  ...(await original<typeof import("./services/safe-download.ts")>()),
  safeDownload: download,
}));

const { getDb } = await import("./db.ts");
const { seedDefaults } = await import("./seed.ts");
const cal = await import("./services/calendar.ts");
const { startScheduler } = await import("./scheduler.ts");
/** seedDefaults' property */
const HOME = 1;

describe("background calendar refresh", () => {
  afterEach(() => {
    download.mockClear();
    vi.useRealTimers();
  });

  it("refreshes stale linked feeds on a timer, and is off at 0", async () => {
    const db = getDb();
    seedDefaults(db);
    const feed = cal.createFeed(db, null, {
      property_id: HOME,
      name: "Airbnb",
      url: "https://www.airbnb.com/calendar/ical/1.ics?s=x",
    });
    vi.useFakeTimers();

    expect(startScheduler(0)).toBeTypeOf("function");
    await vi.advanceTimersByTimeAsync(10 * 60_000);
    expect(download).not.toHaveBeenCalled();

    const stop = startScheduler(180);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(download).toHaveBeenCalledTimes(1);
    expect(cal.listFeeds(db, null)[0]).toMatchObject({ id: feed.id, last_error: null });
    expect(cal.listFeeds(db, null)[0]!.last_synced_at).toBeTruthy();

    // synced just now, so the next ticks skip it until it's stale again
    await vi.advanceTimersByTimeAsync(90 * 60_000);
    expect(download).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(135 * 60_000);
    expect(download).toHaveBeenCalledTimes(2);

    stop();
    await vi.advanceTimersByTimeAsync(400 * 60_000);
    expect(download).toHaveBeenCalledTimes(2);
  });
});
