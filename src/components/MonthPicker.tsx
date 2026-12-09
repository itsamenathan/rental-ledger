import { useEffect, useRef, useState } from "react";
import { Link } from "react-router";
import { monthLabel, monthTitle, shiftMonth, thisMonth } from "../format.ts";
import { useSession } from "../hooks.ts";
import HelpLink from "./HelpLink.tsx";

/**
 * The month's title as a button: opens a year (‹ year ›) and its 12 months to jump to. The year opens a grid of the
 * years the portfolio has data for (`overview.years`, as `YearSelect`), plus this year and the one viewed; ‹ › only
 * step within them. This month is outlined wherever it shows.
 */
export default function MonthPicker({ ym, to }: { ym: string; to: (ym: string) => string }) {
  const [open, setOpen] = useState(false);
  const [year, setYear] = useState(Number(ym.slice(0, 4)));
  const [picking, setPicking] = useState(false);
  const box = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!open) return;
    const away = (e: MouseEvent) => box.current && !box.current.contains(e.target as Node) && setOpen(false);
    const esc = (e: KeyboardEvent) => e.key === "Escape" && setOpen(false);
    document.addEventListener("mousedown", away);
    document.addEventListener("keydown", esc);
    return () => {
      document.removeEventListener("mousedown", away);
      document.removeEventListener("keydown", esc);
    };
  }, [open]);

  const { overview } = useSession();
  const now = thisMonth();
  const nowYear = Number(now.slice(0, 4));
  const years = [...new Set([...overview.years, nowYear, Number(ym.slice(0, 4))])].sort((a, b) => a - b);
  const at = years.indexOf(year);
  const prev = years[at - 1];
  const next = years[at + 1];
  return (
    <div className="month-picker" ref={box}>
      <h1>
        <button
          className="month-title"
          aria-haspopup="dialog"
          aria-expanded={open}
          onClick={() => {
            setYear(Number(ym.slice(0, 4)));
            setPicking(false);
            setOpen((o) => !o);
          }}
        >
          {monthTitle(ym)} <span aria-hidden="true">▾</span>
        </button>
      </h1>
      {open && (
        <div className="month-pop" role="dialog" aria-label="Pick a month">
          <div className="month-pop-head">
            <button
              className="month-pop-step"
              onClick={() => prev !== undefined && setYear(prev)}
              disabled={picking || prev === undefined}
              aria-label="Previous year"
            >
              ‹
            </button>
            <button className="month-pop-year" aria-expanded={picking} onClick={() => setPicking(!picking)}>
              {year} <span aria-hidden="true">{picking ? "▴" : "▾"}</span>
            </button>
            <button
              className="month-pop-step"
              onClick={() => next !== undefined && setYear(next)}
              disabled={picking || next === undefined}
              aria-label="Next year"
            >
              ›
            </button>
          </div>
          {!picking ? (
            <div className="month-pop-grid">
              {Array.from({ length: 12 }, (_, i) => {
                const m = `${year}-${String(i + 1).padStart(2, "0")}`;
                return (
                  <Link
                    key={m}
                    to={to(m)}
                    className={`${m === ym ? "on" : ""} ${m === now ? "now" : ""}`}
                    aria-current={m === ym ? "date" : undefined}
                    onClick={() => setOpen(false)}
                  >
                    {monthLabel(m)}
                  </Link>
                );
              })}
            </div>
          ) : (
            <div className="month-pop-grid years">
              {years.map((y) => (
                <button
                  key={y}
                  className={`${y === year ? "on" : ""} ${y === nowYear ? "now" : ""}`}
                  aria-pressed={y === year}
                  onClick={() => {
                    setYear(y);
                    setPicking(false);
                  }}
                >
                  {y}
                </button>
              ))}
            </div>
          )}
        </div>
      )}
    </div>
  );
}
/** A calendar with today's dot: "go to this month". */
function ThisMonthIcon() {
  return (
    <svg
      viewBox="0 0 24 24"
      width="18"
      height="18"
      fill="none"
      stroke="currentColor"
      strokeWidth="2"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <rect x="3" y="4.5" width="18" height="16.5" rx="2.5" />
      <path d="M3 9.5h18M8 2.5v4M16 2.5v4" />
      <circle cx="12" cy="15" r="2" fill="currentColor" stroke="none" />
    </svg>
  );
}

/**
 * The one way to move between months (Month, Files, Calendar, Manager): ‹ title ›, where the title opens the picker,
 * then a calendar icon back to this month (its slot is kept while on this month, so nothing after it moves).
 * The title has a fixed width so the arrows stay put whatever the month's name. Each is a link, so the month is in
 * the address and Back steps through the months visited. `help` = the page's section id in Help.tsx.
 */
export function MonthNav({ ym, to, help }: { ym: string; to: (ym: string) => string; help?: string }) {
  const now = thisMonth();
  const label = `This month (${monthTitle(now)})`;
  return (
    <div className="month-nav">
      <Link className="icon-btn" to={to(shiftMonth(ym, -1))} aria-label="Previous month">
        ‹
      </Link>
      <MonthPicker ym={ym} to={to} />
      <Link className="icon-btn" to={to(shiftMonth(ym, 1))} aria-label="Next month">
        ›
      </Link>
      {ym === now ? (
        <span className="month-now" aria-hidden="true" />
      ) : (
        <Link className="month-now" to={to(now)} title={label} aria-label={label}>
          <ThisMonthIcon />
        </Link>
      )}
      {help && <HelpLink topic={help} />}
    </div>
  );
}
