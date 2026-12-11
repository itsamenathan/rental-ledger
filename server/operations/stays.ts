import { z } from "zod";
import * as rental from "../services/rental.ts";
import * as ownerStays from "../services/owner-stays.ts";
import * as occCal from "../services/occupancy-calendar.ts";
import * as calendar from "../services/calendar.ts";
import { defineOp, id, monthField, patchOf, ref, type Operation } from "./define.ts";
import { resolveInput } from "./run.ts";

const year = z.number().int().min(2000).max(2100);
const thisMonth = () => new Date().toISOString().slice(0, 7);

// ---- occupancy ----

export const listOccupancy = defineOp({
  name: "list_occupancy",
  area: "occupancy",
  description: "Monthly occupancy records.",
  input: z.object({ year: year.optional() }),
  property: "scope",
  readOnly: true,
  rest: { method: "GET", path: "/occupancy", doc: "?year=" },
  run: ({ db }, input) => rental.listOccupancy(db, input),
});

export const setOccupancyRows: Operation = defineOp({
  name: "set_occupancy_rows",
  area: "occupancy",
  mcp: false,
  input: z.object({ rows: z.array(z.unknown()).max(120) }),
  // Each row names its own property, resolved like one set_occupancy call.
  run: ({ db, actor }, { rows }) =>
    rows.map((row) => rental.upsertOccupancy(db, actor, resolveInput(setOccupancy, db, row))),
});

export const setOccupancy: Operation = defineOp({
  name: "set_occupancy",
  area: "occupancy",
  description:
    "Create or update a month's occupancy (nights booked, owner/personal nights, check-ins). Fields left out keep their saved values; owner nights come from owner stays in months that have any.",
  input: rental.occupancyInput,
  property: "one",
  rest: {
    method: "PUT",
    path: "/occupancy",
    doc:
      "{month, nights_available?, nights_booked?, owner_nights?, check_ins?, notes?}, or an array of them; fields " +
      "left out keep their saved values, and owner_nights is ignored for months with owner stays (derived from them)",
    arrayBody: { op: setOccupancyRows, key: "rows" },
  },
  run: ({ db, actor }, input) => rental.upsertOccupancy(db, actor, input),
});

export const deleteOccupancy = defineOp({
  name: "delete_occupancy",
  area: "occupancy",
  mcp: false,
  input: z.object({ id }),
  rest: { method: "DELETE", path: "/occupancy/:id" },
  run: ({ db, actor }, { id }) => rental.deleteOccupancy(db, actor, id),
});

export const compareOccupancyCalendar = defineOp({
  name: "compare_occupancy_calendar",
  area: "occupancy",
  description:
    "For each month of a year: the calendar's guest nights and check-ins vs the saved occupancy. Only months " +
    'that have ended and have at least one calendar reservation are compared (otherwise status "not_ended" or ' +
    '"no_data", which is not zero). calendar_lower means the calendar has fewer nights than saved, possibly a ' +
    "booked-direct reservation it doesn't know about. Months that differ list the reservations counted (stays) and kept " +
    "(non-null when the user said to keep the saved numbers; those aren't asked about again).",
  input: z.object({ year }),
  property: "one",
  readOnly: true,
  rest: {
    method: "GET",
    path: "/occupancy/calendar",
    doc: "?year= calendar vs saved guest nights per month (ended months with calendar data)",
  },
  run: ({ db }, input) => occCal.compareOccupancyCalendar(db, input),
});

export const applyCalendarToOccupancy = defineOp({
  name: "apply_calendar_to_occupancy",
  area: "occupancy",
  description:
    "Copy the calendar's guest nights and check-ins into the saved occupancy for the given months (owner nights, " +
    "available nights and notes are kept). Months where the calendar is lower are skipped unless " +
    "confirm_lower=true, which needs the user's explicit OK for those months.",
  input: occCal.applyInput,
  property: "one",
  rest: {
    method: "POST",
    path: "/occupancy/calendar/apply",
    doc: "{months: [YYYY-MM], confirm_lower?} copy calendar nights/check-ins",
  },
  run: ({ db, actor }, input) => occCal.applyCalendarToOccupancy(db, actor, input),
});

export const keepOccupancyNumbers = defineOp({
  name: "keep_occupancy_numbers",
  area: "occupancy",
  description:
    "Keep the saved guest nights of a month whose calendar numbers differ (for example a booked-direct reservation " +
    "the calendar doesn't know), so it stops showing on the To do list. Asked again if either side's numbers change. " +
    "Only with the user's OK.",
  input: occCal.keepInput.extend({ note: occCal.keepInput.shape.note.describe("Why the saved numbers are right") }),
  property: "one",
  rest: {
    method: "POST",
    path: "/occupancy/calendar/keep",
    status: 201,
    doc: "{month, note?} the saved guest nights are right; DELETE /:id asks again",
  },
  run: ({ db, actor }, input) => occCal.keepOccupancyNumbers(db, actor, input),
});

export const unkeepOccupancyNumbers = defineOp({
  name: "unkeep_occupancy_numbers",
  area: "occupancy",
  mcp: false,
  input: z.object({ id }),
  rest: { method: "DELETE", path: "/occupancy/calendar/keep/:id" },
  run: ({ db, actor }, { id }) => occCal.unkeepOccupancyNumbers(db, actor, id),
});

// ---- owner stays ----

export const listOwnerStays = defineOp({
  name: "list_owner_stays",
  area: "occupancy",
  description:
    "Owner stays (personal use) by date: owner, family, below-market, with nights and nights_in_year. end_date is the " +
    "checkout day (not counted).",
  input: z.object({ year: year.optional() }),
  property: "scope",
  readOnly: true,
  rest: { method: "GET", path: "/owner-stays", doc: "?year=" },
  run: ({ db }, input) => ownerStays.listOwnerStays(db, input),
});

export const addOwnerStay = defineOp({
  name: "add_owner_stay",
  area: "occupancy",
  description:
    "Record an owner stay (personal use) by date. Its nights become that month's owner (personal) nights, split by each " +
    "night's date across months and years. Rejects overlaps with another owner stay; returns warnings when it " +
    "overlaps guest reservations on the calendar.",
  input: ownerStays.ownerStayInput,
  property: "one",
  rest: {
    method: "POST",
    path: "/owner-stays",
    status: 201,
    doc: "{start_date, end_date (checkout), kind?, note?}",
  },
  run: ({ db, actor }, input) => ownerStays.addOwnerStay(db, actor, input),
});

export const listOwnerStayCandidates = defineOp({
  name: "list_owner_stay_candidates",
  area: "occupancy",
  description:
    "Blocked calendar ranges in a year with no guest reservation from any source, that may be owner stays. " +
    "signal: strong (blocked on every calendar that reaches back that far), unclear (only one calendar can " +
    "tell), weak (open on another calendar, a one-night turnover block, or a long closure). Nothing counts until " +
    "the user confirms: add_owner_stay with the range, or dismiss_owner_stay_candidate.",
  input: z.object({ year }),
  property: "one",
  readOnly: true,
  rest: {
    method: "GET",
    path: "/owner-stays/candidates",
    doc: "?year= blocked calendar ranges that may be owner stays",
  },
  run: ({ db }, input) => occCal.ownerStayCandidates(db, input),
});

export const dismissOwnerStayCandidate = defineOp({
  name: "dismiss_owner_stay_candidate",
  area: "occupancy",
  description: 'Remember that a suggested blocked range is not an owner stay ("Not a stay").',
  input: occCal.dismissInput,
  property: "one",
  rest: {
    method: "POST",
    path: "/owner-stays/dismissals",
    status: 201,
    doc: '{start_date, end_date} "not a stay"; DELETE /:id suggests it again',
  },
  run: ({ db, actor }, input) => occCal.dismissCandidate(db, actor, input),
});

export const undismissOwnerStayCandidate = defineOp({
  name: "undismiss_owner_stay_candidate",
  area: "occupancy",
  mcp: false,
  input: z.object({ id }),
  rest: { method: "DELETE", path: "/owner-stays/dismissals/:id" },
  run: ({ db, actor }, { id }) => occCal.undismissCandidate(db, actor, id),
});

export const getOwnerStay = defineOp({
  name: "get_owner_stay",
  area: "occupancy",
  mcp: false,
  readOnly: true,
  input: z.object({ id }),
  rest: { method: "GET", path: "/owner-stays/:id" },
  run: ({ db }, { id }) => ownerStays.getOwnerStay(db, id),
});

export const updateOwnerStay = defineOp({
  name: "update_owner_stay",
  area: "occupancy",
  description: "Change an owner stay's dates, kind or note.",
  input: z.object({ id: z.number().int(), ...ownerStays.ownerStayPatch.shape }),
  rest: { method: "PATCH", path: "/owner-stays/:id" },
  run: ({ db, actor }, { id, ...patch }) => ownerStays.updateOwnerStay(db, actor, id, patch),
});

export const deleteOwnerStay = defineOp({
  name: "delete_owner_stay",
  area: "occupancy",
  description: "Delete an owner stay. A month left with no stays goes back to its typed owner nights.",
  input: z.object({ id: z.number().int() }),
  destructive: true,
  rest: { method: "DELETE", path: "/owner-stays/:id" },
  run: ({ db, actor }, { id }) => ownerStays.deleteOwnerStay(db, actor, id),
});

// ---- booking calendar ----

export const getCalendar = defineOp({
  name: "get_calendar",
  area: "calendar",
  description:
    "Booking calendar for whole months: reservations and blocks from the iCal feeds, past stays from imported " +
    "reservation history and saved manager statements (each event has a source), which event holds each night " +
    "(a reservation beats a block), and per-month booked/blocked/free nights and check-ins.",
  input: z.object({
    from_month: monthField.optional().describe("YYYY-MM, default this month"),
    to_month: monthField.optional().describe("YYYY-MM, default from_month"),
  }),
  property: "one",
  readOnly: true,
  rest: {
    method: "GET",
    path: "/calendar",
    params: { from: "from_month", to: "to_month" },
    doc: "?from=YYYY-MM&to= reservations/blocks, which holds each night, booked/blocked/free per month",
  },
  run: ({ db, actor }, { from_month, to_month, property_id }) =>
    calendar.getCalendar(db, actor, { from_month: from_month ?? thisMonth(), to_month, property_id }),
});

export const listCalendarFeeds = defineOp({
  name: "list_calendar_feeds",
  area: "calendar",
  description: "iCal feeds imported into the booking calendar, with last sync and error.",
  property: "scope",
  readOnly: true,
  rest: { method: "GET", path: "/calendar/feeds" },
  run: ({ db, actor }, { property_id }) => calendar.listFeeds(db, actor, { property_id }),
});

export const addCalendarFeed = defineOp({
  name: "add_calendar_feed",
  area: "calendar",
  description: "Add an iCal export link (Airbnb/VRBO) to import into the booking calendar, then sync it.",
  input: calendar.feedInput,
  property: "one",
  run: ({ db, actor }, input) => calendar.addFeed(db, actor, input),
});

export const createCalendarFeed = defineOp({
  name: "create_calendar_feed",
  area: "calendar",
  mcp: false,
  input: calendar.feedInput,
  property: "one",
  rest: { method: "POST", path: "/calendar/feeds", status: 201, doc: "{name, url?}" },
  run: ({ db, actor }, input) => calendar.createFeed(db, actor, input),
});

export const updateCalendarFeed = defineOp({
  name: "update_calendar_feed",
  area: "calendar",
  mcp: false,
  input: z.object({ id, ...patchOf(calendar.feedUpdateFields).shape }),
  rest: { method: "PATCH", path: "/calendar/feeds/:id" },
  run: ({ db, actor }, { id, ...patch }) => calendar.updateFeed(db, actor, id, patch),
});

export const deleteCalendarFeed = defineOp({
  name: "delete_calendar_feed",
  area: "calendar",
  mcp: false,
  input: z.object({ id }),
  rest: { method: "DELETE", path: "/calendar/feeds/:id", doc: "removes its events" },
  run: ({ db, actor }, { id }) => calendar.deleteFeed(db, actor, id),
});

export const refreshCalendarFeed = defineOp({
  name: "refresh_calendar_feed",
  area: "calendar",
  mcp: false,
  input: z.object({ id }),
  rest: { method: "POST", path: "/calendar/feeds/:id/refresh", doc: "download the iCal link now" },
  run: ({ db, actor }, { id }) => calendar.refreshFeed(db, actor, id),
});

export const importIcs = defineOp({
  name: "import_ics",
  area: "calendar",
  mcp: false,
  input: z.object({ id, text: z.string() }),
  rest: { method: "POST", path: "/calendar/feeds/:id/import", body: "text", doc: "the .ics file's text as the body" },
  run: ({ db, actor }, { id, text }) => calendar.syncFeedText(db, actor, id, text),
});

export const refreshCalendarFeeds = defineOp({
  name: "refresh_calendar_feeds",
  area: "calendar",
  description: "Download linked iCal feeds now and update the calendar (one feed by id, or all).",
  input: z.object({
    feed_id: z.number().int().optional(),
    stale_minutes: z.number().int().min(0).optional().describe("Skip feeds synced more recently than this"),
  }),
  property: "scope",
  // The tool has always refreshed every property's feeds when none is named.
  mcp: {
    fields: { property: ref.optional().describe('Property name or id, or "all" (the default) for every property') },
    defaults: { property: "all" },
  },
  rest: { method: "POST", path: "/calendar/refresh", doc: "{stale_minutes?} refresh every linked feed" },
  run: ({ db, actor }, input) => calendar.refreshNow(db, actor, input),
});

export const getReservationHistory = defineOp({
  name: "get_reservation_history",
  area: "calendar",
  mcp: false,
  readOnly: true,
  property: "one",
  rest: {
    method: "GET",
    path: "/calendar/history",
    doc: "past reservations imported from a reservations export, and how many saved manager statements add",
  },
  run: ({ db }, input) => calendar.getHistory(db, input),
});

export const importReservationHistory = defineOp({
  name: "import_reservation_history",
  area: "calendar",
  description:
    "Add past reservations to the booking calendar from a reservations export CSV (Airbnb: Reservations → Export to " +
    "CSV; needs start and end date columns, uses the confirmation code to update on re-import). Cancelled " +
    "requests and reservations that haven't ended are skipped (the iCal feed covers those). With several listings in " +
    "the file, pass `listing`. Use dry_run=true first.",
  input: calendar.historyInput,
  property: "one",
  rest: { method: "POST", path: "/calendar/history", doc: "{csv, listing?, dry_run?}" },
  run: ({ db, actor }, input) => calendar.importReservationHistory(db, actor, input),
});

export const clearReservationHistory = defineOp({
  name: "clear_reservation_history",
  area: "calendar",
  description: "Remove every reservation imported with import_reservation_history for one property.",
  property: "one",
  destructive: true,
  rest: { method: "DELETE", path: "/calendar/history" },
  run: ({ db, actor }, input) => calendar.clearHistory(db, actor, input),
});

export const stayOperations = [
  listOccupancy,
  setOccupancy,
  setOccupancyRows,
  deleteOccupancy,
  compareOccupancyCalendar,
  applyCalendarToOccupancy,
  keepOccupancyNumbers,
  unkeepOccupancyNumbers,
  listOwnerStays,
  addOwnerStay,
  // before `/owner-stays/:id`, which would take "candidates" for an id
  listOwnerStayCandidates,
  dismissOwnerStayCandidate,
  undismissOwnerStayCandidate,
  getOwnerStay,
  updateOwnerStay,
  deleteOwnerStay,
  getCalendar,
  listCalendarFeeds,
  addCalendarFeed,
  createCalendarFeed,
  updateCalendarFeed,
  deleteCalendarFeed,
  refreshCalendarFeed,
  importIcs,
  refreshCalendarFeeds,
  getReservationHistory,
  importReservationHistory,
  clearReservationHistory,
];
