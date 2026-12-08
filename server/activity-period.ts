export const ACTIVITY_PERIODS = ["24h", "7d", "30d", "90d", "365d"] as const;
export type ActivityPeriod = (typeof ACTIVITY_PERIODS)[number];
export const DEFAULT_ACTIVITY_PERIOD: ActivityPeriod = "7d";

const DAY = 86_400_000;
const periods = {
  "24h": { days: 1, bins: 8 },
  "7d": { days: 7, bins: 7 },
  "30d": { days: 30, bins: 6 },
  "90d": { days: 90, bins: 9 },
  "365d": { days: 365, bins: 12 },
} satisfies Record<ActivityPeriod, { days: number; bins: number }>;

export function activityWindow(period: ActivityPeriod, now: Date) {
  const { days, bins } = periods[period];
  const end = now.getTime();
  const today = Math.floor(end / DAY) * DAY;
  const start = period === "24h" ? end - DAY : today - (days - 1) * DAY;
  const iso = (ms: number) => new Date(ms).toISOString();
  const boundary = (i: number) =>
    period === "24h" ? start + (i * DAY) / bins : start + Math.floor((i * days) / bins) * DAY;

  return {
    start: iso(start),
    end: iso(end),
    previousStart: iso(start - days * DAY),
    previousEnd: iso(end - days * DAY),
    today: iso(today).slice(0, 10),
    yesterday: iso(today - DAY).slice(0, 10),
    bins: Array.from({ length: bins }, (_, i) => ({
      start: iso(boundary(i)),
      // Clamp the last bucket to now. The other buckets end on their regular boundary.
      end: iso(Math.min(boundary(i + 1), end)),
    })),
  };
}
