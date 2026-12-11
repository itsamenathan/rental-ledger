/**
 * Which rows of a manager month are ticked to add. The review reloads after every Add, so a row the person
 * unticked, or a category they picked, has to survive adding the other section.
 */

/**
 * The ticked rows once the review has loaded again. A row that was already missing keeps the person's choice,
 * ticked or not; a row that has just turned up missing starts ticked; a row that is no longer missing drops out.
 * `previouslyMissing` is null for the first review of a month. A new row ticks only if it is in `tickNew` (all of
 * `nowMissing` unless told otherwise: an invoice line with no category yet starts unticked).
 */
export function nextTicks(
  previouslyMissing: ReadonlySet<string> | null,
  ticked: ReadonlySet<string>,
  nowMissing: readonly string[],
  tickNew: readonly string[] = nowMissing,
): Set<string> {
  const startTicked = new Set(tickNew);
  return new Set(nowMissing.filter((id) => (previouslyMissing?.has(id) ? ticked.has(id) : startTicked.has(id))));
}

/** The category picks that still belong to a row that is missing. */
export function keepPicks<T>(picks: Readonly<Record<string, T>>, nowMissing: readonly string[]): Record<string, T> {
  const missing = new Set(nowMissing);
  return Object.fromEntries(Object.entries(picks).filter(([key]) => missing.has(key)));
}
