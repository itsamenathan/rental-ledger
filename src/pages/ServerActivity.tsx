import { ACTIVITY_PERIODS, DEFAULT_ACTIVITY_PERIOD, type ActivityPeriod } from "../../server/activity-period.ts";
import { useState, type ReactNode } from "react";
import type { serverActivity } from "../../server/services/audit.ts";
import HelpLink from "../components/HelpLink.tsx";
import { useApi } from "../hooks.ts";

type Activity = ReturnType<typeof serverActivity>;
type Event = Activity["recent"][number];

const actions: Record<Event["kind"], [verb: string, item: string, plural: string, icon: string]> = {
  added: ["Added", "transaction", "transactions", "+"],
  edited: ["Edited", "transaction", "transactions", "✎"],
  reviewed: ["Reviewed", "transaction", "transactions", "✓"],
  imported: ["Imported", "transaction", "transactions", "↓"],
  deleted: ["Deleted", "transaction", "transactions", "−"],
  restored: ["Restored", "transaction", "transactions", "↶"],
  attached: ["Attached", "receipt", "receipts", "↑"],
  unlinked: ["Removed", "receipt", "receipts", "−"],
};

const periodLabels: Record<ActivityPeriod, string> = {
  "24h": "Last 24 hours",
  "7d": "Last 7 days",
  "30d": "Last 30 days",
  "90d": "Last 90 days",
  "365d": "Last 365 days",
};
const intervalLabels: Record<ActivityPeriod, string> = {
  "24h": "3-hour interval",
  "7d": "day",
  "30d": "5-day interval",
  "90d": "10-day interval",
  "365d": "interval",
};

const clock = new Intl.DateTimeFormat(undefined, {
  hour: "2-digit",
  minute: "2-digit",
  hourCycle: "h23",
  timeZone: "UTC",
});
const shortDay = new Intl.DateTimeFormat(undefined, { month: "short", day: "numeric", timeZone: "UTC" });
const weekday = new Intl.DateTimeFormat(undefined, { weekday: "short", timeZone: "UTC" });
const fullDay = new Intl.DateTimeFormat(undefined, {
  weekday: "long",
  month: "short",
  day: "numeric",
  timeZone: "UTC",
});
const dayDate = (day: string) => new Date(`${day}T00:00:00Z`);

function ActivityChart({
  points,
  period,
  metric,
  title,
}: {
  points: Activity["chart"];
  period: ActivityPeriod;
  metric: "changes" | "active_logins";
  title: string;
}) {
  const max = Math.max(1, ...points.map((point) => point[metric]));
  const format = period === "24h" ? clock : period === "7d" ? weekday : shortDay;
  return (
    <section className="card">
      <h2>{title}</h2>
      <ul className="server-activity-chart" style={{ gridTemplateColumns: `repeat(${points.length}, minmax(0, 1fr))` }}>
        {points.map((point) => {
          const date = new Date(point.start);
          const count = point[metric].toLocaleString();
          const end = new Date(point.end);
          const range =
            period === "7d"
              ? fullDay.format(date)
              : period === "24h"
                ? `${shortDay.format(date)} ${clock.format(date)} to ${shortDay.format(end)} ${clock.format(end)} UTC`
                : shortDay.formatRange(date, new Date(Math.max(date.getTime(), end.getTime() - 1)));
          return (
            <li key={point.start} aria-label={`${range}, ${count}`} title={`${range} · ${count}`}>
              <div className="server-activity-column" aria-hidden="true">
                <div className="server-activity-bar" style={{ height: `${(point[metric] / max) * 100}%` }}>
                  <span>{count}</span>
                </div>
              </div>
              <time dateTime={point.start} aria-hidden="true">
                {format.format(date)}
              </time>
            </li>
          );
        })}
      </ul>
    </section>
  );
}

const types: Record<Event["kind"], string> = {
  added: "Transactions added",
  edited: "Transactions edited",
  reviewed: "Transactions reviewed",
  imported: "Transactions imported",
  deleted: "Transactions deleted",
  restored: "Transactions restored",
  attached: "Receipts attached",
  unlinked: "Receipts removed",
};

function ChangesByType({ breakdown }: { breakdown: Activity["by_type"] }) {
  const max = breakdown[0]?.count ?? 1;
  return (
    <section className="card">
      <h2>Changes by type</h2>
      {breakdown.length === 0 ? (
        <p className="empty">No changes in this period.</p>
      ) : (
        <ul className="server-activity-breakdown">
          {breakdown.map(({ kind, count }) => (
            <li key={kind}>
              <span>{types[kind]}</span>
              <span aria-hidden="true" className="server-activity-track">
                <span style={{ width: `${(count / max) * 100}%` }} />
              </span>
              <strong>{count.toLocaleString()}</strong>
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}

const metrics = {
  active_logins: "Active logins",
  active_portfolios: "Active portfolios",
  changes: "Changes",
} as const;

function PeriodTotals({ data, period }: { data: Activity; period: ActivityPeriod }) {
  return (
    <dl className="server-activity-stats">
      {(Object.keys(metrics) as (keyof typeof metrics)[]).map((key) => {
        const delta = data[key] - data.previous[key];
        const previous = period === "7d" ? "last week" : "the prior period";
        return (
          <div key={key}>
            <dt>{metrics[key]}</dt>
            <dd>{data[key].toLocaleString()}</dd>
            <dd className="muted">
              {delta === 0
                ? `Same as ${previous}`
                : `${Math.abs(delta).toLocaleString()} ${delta > 0 ? "more" : "fewer"} than ${previous}`}
            </dd>
          </div>
        );
      })}
    </dl>
  );
}

const PAGE_SIZE = 20;

export default function ServerActivity({ events }: { events: (period: ActivityPeriod) => ReactNode }) {
  const [period, setPeriod] = useState(DEFAULT_ACTIVITY_PERIOD);
  const path = `/api/admin/activity?period=${period}`;
  const request = useApi<Activity>(path);
  const data = request.dataPath === path ? request.data : null;
  const { error, reload } = request;
  const [showServer, setShowServer] = useState(false);
  const [visible, setVisible] = useState(PAGE_SIZE);

  const [kind, setKind] = useState<Event["kind"] | null>(null);
  const recent = kind ? data?.recent.filter((event) => event.kind === kind) : data?.recent;

  const byDay = new Map<string, Event[]>();
  for (const event of recent?.slice(0, visible) ?? []) {
    const rows = byDay.get(event.day);
    if (rows) rows.push(event);
    else byDay.set(event.day, [event]);
  }
  const interval = intervalLabels[period];

  return (
    <div className="server-activity">
      <section className="card">
        <div className="section-head server-activity-head">
          <h2>
            Server activity <HelpLink topic="server-activity" />
          </h2>
          <label className="server-activity-control small">
            <span className="muted">Time range · UTC</span>
            <select
              value={period}
              onChange={(event) => {
                const selected = ACTIVITY_PERIODS.find((value) => value === event.target.value);
                if (selected) {
                  setPeriod(selected);
                  setVisible(PAGE_SIZE);
                }
              }}
            >
              {ACTIVITY_PERIODS.map((value) => (
                <option key={value} value={value}>
                  {periodLabels[value]}
                </option>
              ))}
            </select>
          </label>
        </div>
        {error && (
          <div className="alert error" role="alert">
            {error}{" "}
            <button className="btn small" onClick={() => void reload()}>
              Retry
            </button>
          </div>
        )}
        {!data && !error && (
          <p className="muted small" role="status">
            Loading activity…
          </p>
        )}
        {data && <PeriodTotals data={data} period={period} />}
      </section>
      <section className="card">
        <div className="section-head server-activity-head">
          <h2>Recent activity</h2>
          <div className="chips" role="group" aria-label="Activity to show">
            <button
              className={`chip${showServer ? "" : " on"}`}
              aria-pressed={!showServer}
              onClick={() => setShowServer(false)}
            >
              Portfolio activity
            </button>
            <button
              className={`chip${showServer ? " on" : ""}`}
              aria-pressed={showServer}
              onClick={() => setShowServer(true)}
            >
              Server events
            </button>
          </div>
        </div>
        {!showServer && (
          <label className="server-activity-control server-activity-filter small">
            <span>Action</span>
            <select
              aria-label="Action"
              value={kind ?? ""}
              onChange={(e) => {
                setKind((e.target.value || null) as Event["kind"] | null);
                setVisible(PAGE_SIZE);
              }}
            >
              <option value="">All actions</option>
              {Object.entries(types).map(([value, label]) => (
                <option key={value} value={value}>
                  {label}
                </option>
              ))}
            </select>
          </label>
        )}
        {!showServer && recent?.length === 0 && (
          <p className="empty">
            {kind ? "No activity of this type in this period." : "No transaction or receipt activity in this period."}
          </p>
        )}
        {!showServer &&
          data &&
          [...byDay].map(([day, rows]) => {
            return (
              <div key={day} className="server-activity-day">
                <h3>
                  {day === data.today ? "Today" : day === data.yesterday ? "Yesterday" : fullDay.format(dayDate(day))}
                </h3>
                <ul>
                  {rows.map(({ actor, kind, count }, i) => {
                    const [verb, item, plural, icon] = actions[kind];
                    return (
                      <li key={i}>
                        <span className="server-activity-icon" aria-hidden="true">
                          {icon}
                        </span>
                        <strong>{actor}</strong>
                        <span>
                          {verb} {count.toLocaleString()} {count === 1 ? item : plural}
                        </span>
                      </li>
                    );
                  })}
                </ul>
              </div>
            );
          })}
        {!showServer && recent && recent.length > visible && (
          <button className="btn small server-activity-more" onClick={() => setVisible(visible + PAGE_SIZE)}>
            Show more
          </button>
        )}
      </section>
      {showServer && events(period)}
      {data && (
        <>
          <div className="grid-2">
            <ActivityChart points={data.chart} period={period} metric="changes" title={`Changes by ${interval}`} />
            <ActivityChart
              points={data.chart}
              period={period}
              metric="active_logins"
              title={`People active by ${interval}`}
            />
          </div>
          <ChangesByType breakdown={data.by_type} />
        </>
      )}
    </div>
  );
}
