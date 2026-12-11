# Calendar, owner stays and occupancy

- Booking calendar (`server/services/calendar.ts`): feed events are upserted by uid on each sync; a missing event is
  deleted only if it hasn't ended (cancelled). Older stays come from `calendar_events` rows with `source = 'history'`
  (an imported Airbnb reservations CSV, `feed_id` null, uid = confirmation code, past stays only; syncs never touch
  them; a day-first export is read day-first via `guessDateFormat`, and rows whose dates still can't be read are
  listed in `unreadable_rows` and left out) and from saved manager statements (derived on every read, negative ids, nothing stored). `listEvents` drops a
  reservation that overlaps one from a higher source (feed > history > statement). The production server refreshes
  linked feeds every `CALENDAR_REFRESH_MINUTES` (`server/scheduler.ts`, started in `main.ts`, never in `vp dev`).
- Calendar grid (`src/pages/Calendar.tsx`): each reservation is a bar from the middle of its check-in day to the
  morning of its checkout day (Hostaway style; `CHECK_IN_AT`/`CHECK_OUT_AT` are assumed, not a setting), built from `nights` and cut per
  week row; click the bar, not the day. The page loads the month before and after so bars reach the greyed days.
- Owner stays (`server/services/owner-stays.ts`, `owner_stays`): personal-use stays by date, end_date = checkout day
  (not a night), each night counted in its own month/year. Occupancy stays the record of rental/personal days, but
  owner_nights is derived on read: for a (property, month) with any stay night it is the stays' nights, else the
  stored number. Every read goes through `occupancyRows` (listOccupancy, `occupancyTotals`, summary, month detail,
  tax report); never sum `occupancy.owner_nights` directly. `upsertOccupancy` keeps the stored owner_nights for months
  with stays (the UI locks the cell), so deleting the last stay brings the typed number back. Months with stays but no
  saved row add personal nights only (no available nights; `missing_occupancy` still fires). Overlapping stays in one
  property are refused; overlapping guest nights only warn.
- Calendar → occupancy (`server/services/occupancy-calendar.ts`) never writes on its own. `compareOccupancyCalendar`
  reads `calendarMonths` (shared with `getCalendar`) and offers only ended months with a calendar reservation;
  `incomplete` lists feeds whose earliest event starts after the month began (Airbnb's ~60-day export) unless
  reservation history covers it, and the tax report's "before you file" item skips those months.
  `applyCalendarToOccupancy` writes only nights_booked/check_ins through `upsertOccupancy` (passing the stored
  owner_nights/notes/available through, since zod fills defaults) and skips lower calendar numbers without
  `confirm_lower`. "Keep mine" (`keepOccupancyNumbers`, `occupancy_calendar_keeps`) snapshots both sides' nights and
  check-ins; `MonthCompare.kept` is set only while they still match, so a change on either side asks again. Kept months
  leave To do and the tax report check. Differing months carry `stays` (the reservations counted) for the To do row. `ownerStayCandidates` groups block-held nights (no reservation from any source) while they share a
  block event; only feeds whose data reaches the range vote (strong = blocked on every covering feed, unclear = one
  covering feed, weak = open on another feed, a 1-night block next to a guest, or > 31 nights). "Not a stay" is
  `owner_stay_dismissals` (exact start/end). The confident items (strong blocks, and fully covered months that
  differ, this year and last) are To do items via `occupancyAttention` and count in the badge; the Occupancy page
  only links to them and keeps the less certain blocks behind "Pick from blocked calendar dates".
