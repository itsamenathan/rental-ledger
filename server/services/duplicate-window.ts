/**
 * How many days either side of a date still count as "the same day" when looking for a possible duplicate: the entry
 * form's warning, the offline-replay flag, the Manager review's warning and the CSV import's default "possible match"
 * window all read it. Shared with the app (the CSV page's starting choice), so it imports nothing.
 */
export const POSSIBLE_DUPLICATE_DAYS = 3;
