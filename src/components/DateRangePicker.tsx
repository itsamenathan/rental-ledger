import { useId, useLayoutEffect, useRef, useState, type KeyboardEvent } from "react";
import { monthWeeks, weekdayNames } from "../calendar.ts";
import { fmtDate, fmtDayDate, monthTitle, shiftMonth, today } from "../format.ts";
import { useSession } from "../hooks.ts";
import { Modal } from "../lib.tsx";

interface DateRange {
  start: string;
  end: string;
}

function rangeLabel({ start, end }: DateRange) {
  if (!start || !end) return "Any date";
  return start === end ? fmtDate(start) : `${fmtDate(start)} – ${fmtDate(end)}`;
}

export default function DateRangePicker({
  value,
  onChange,
}: {
  value: DateRange;
  onChange: (range: DateRange) => void;
}) {
  const [open, setOpen] = useState(false);
  const labelId = useId();
  const valueId = useId();
  const trigger = useRef<HTMLButtonElement>(null);
  const close = () => {
    setOpen(false);
    trigger.current?.focus();
  };

  return (
    <div className="date-range-field">
      <span id={labelId}>Date range</span>
      <button
        ref={trigger}
        type="button"
        className="btn"
        aria-haspopup="dialog"
        aria-expanded={open}
        aria-labelledby={`${labelId} ${valueId}`}
        onClick={() => setOpen(true)}
      >
        <span id={valueId}>{rangeLabel(value)}</span>
      </button>
      {open && (
        <DateRangeCalendar
          value={value}
          onClose={close}
          onApply={(range) => {
            onChange(range);
            close();
          }}
        />
      )}
    </div>
  );
}

function DateRangeCalendar({
  value,
  onClose,
  onApply,
}: {
  value: DateRange;
  onClose: () => void;
  onApply: (range: DateRange) => void;
}) {
  const { settings } = useSession();
  const currentDay = today();
  const [activeDay, setActiveDay] = useState(value.start || currentDay);
  const [draft, setDraft] = useState(value);
  const focusDay = useRef<HTMLButtonElement>(null);
  const moveFocus = useRef(true);
  const month = activeDay.slice(0, 7);
  const weeks = monthWeeks(month, settings.week_start);

  useLayoutEffect(() => {
    if (!moveFocus.current) return;
    moveFocus.current = false;
    focusDay.current?.focus();
  }, [activeDay]);

  const pick = (day: string) => {
    setActiveDay(day);
    if (!draft.start || draft.end) setDraft({ start: day, end: "" });
    else if (day < draft.start) setDraft({ start: day, end: draft.start });
    else setDraft({ start: draft.start, end: day });
  };

  const moveDay = (event: KeyboardEvent<HTMLButtonElement>) => {
    const offsets: Record<string, number> = { ArrowLeft: -1, ArrowRight: 1, ArrowUp: -7, ArrowDown: 7 };
    const offset = offsets[event.key];
    if (offset === undefined) return;
    event.preventDefault();
    const date = new Date(`${activeDay}T00:00:00Z`);
    date.setUTCDate(date.getUTCDate() + offset);
    moveFocus.current = true;
    setActiveDay(date.toISOString().slice(0, 10));
  };

  return (
    <Modal title="Date range" onClose={onClose}>
      <p className="muted small date-range-instructions" aria-live="polite">
        {draft.end
          ? rangeLabel(draft)
          : draft.start
            ? `${fmtDate(draft.start)} selected. Pick an end date or apply for one day.`
            : "Pick a start and end date."}
      </p>
      <div className="date-range-month">
        <button
          type="button"
          className="icon-btn"
          aria-label="Previous month"
          onClick={() => setActiveDay(`${shiftMonth(month, -1)}-01`)}
        >
          ‹
        </button>
        <strong aria-live="polite">{monthTitle(month)}</strong>
        <button
          type="button"
          className="icon-btn"
          aria-label="Next month"
          onClick={() => setActiveDay(`${shiftMonth(month, 1)}-01`)}
        >
          ›
        </button>
      </div>
      <table className="date-range-calendar" aria-label={monthTitle(month)}>
        <thead>
          <tr>
            {weekdayNames(settings.week_start).map((name) => (
              <th key={name} scope="col">
                {name}
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {weeks.map((week) => (
            <tr key={week[0]}>
              {week.map((day) => {
                if (!day.startsWith(month)) return <td key={day} />;
                const endpoint = day === draft.start || day === draft.end;
                const within = day > draft.start && day < draft.end;
                return (
                  <td key={day} className={within ? "in-range" : undefined}>
                    <button
                      type="button"
                      ref={day === activeDay ? focusDay : undefined}
                      tabIndex={day === activeDay ? 0 : -1}
                      className={endpoint ? "range-endpoint" : undefined}
                      aria-label={fmtDayDate(day)}
                      aria-current={day === currentDay ? "date" : undefined}
                      aria-pressed={endpoint || within}
                      onKeyDown={moveDay}
                      onClick={() => pick(day)}
                    >
                      {Number(day.slice(-2))}
                    </button>
                  </td>
                );
              })}
            </tr>
          ))}
        </tbody>
      </table>
      <div className="form-actions">
        {value.start && (
          <button type="button" className="link small" onClick={() => onApply({ start: "", end: "" })}>
            Clear dates
          </button>
        )}
        <span className="spacer" />
        <button type="button" className="btn" onClick={onClose}>
          Cancel
        </button>
        <button
          type="button"
          className="btn primary"
          disabled={!draft.start}
          onClick={() => onApply({ start: draft.start, end: draft.end || draft.start })}
        >
          Apply range
        </button>
      </div>
    </Modal>
  );
}
