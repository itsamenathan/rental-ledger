/** Which Help topics this browser has opened, for HelpLink's first-visit label. */
/**
 * Per browser, how many times each Help topic's "?" has been shown, or -1 once that topic was opened. Only a
 * convenience: when storage is blocked the link is simply always the plain "?".
 */
const KEY = "help-seen";
/** After this many page views without opening it, the label stops asking. */
const SHOW_LABEL = 5;

function read(): Record<string, number> {
  try {
    return JSON.parse(localStorage.getItem(KEY) ?? "{}") as Record<string, number>;
  } catch {
    return {};
  }
}
function write(v: Record<string, number>) {
  try {
    localStorage.setItem(KEY, JSON.stringify(v));
  } catch {
    // storage blocked: nothing to remember
  }
}

/** Called when a topic is read (its "?" clicked, or Help opened at it), so its pages stop offering it. */
export function markHelpSeen(topic: string) {
  write({ ...read(), [topic]: -1 });
}

/** Counts one view and says whether the label still shows. Never throws; no storage = no label. */
export function labelFor(topic: string) {
  const seen = read();
  const n = seen[topic] ?? 0;
  if (n < 0 || n >= SHOW_LABEL) return false;
  write({ ...seen, [topic]: n + 1 });
  // read back: if storage didn't keep it, the label would never stop, so leave it off
  return read()[topic] === n + 1;
}
