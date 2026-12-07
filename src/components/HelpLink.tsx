import { useState } from "react";
import { Link } from "react-router";
import { labelFor, markHelpSeen } from "../help-seen.ts";

/**
 * A small "?" next to a page's title, opening that page's section of Help (`src/pages/Help.tsx`). Until someone has
 * opened that section (or seen the page a few times), it also says "How this works", so new people find Help.
 */
export default function HelpLink({ topic }: { topic: string }) {
  const [label] = useState(() => {
    try {
      return labelFor(topic);
    } catch {
      return false;
    }
  });
  return (
    <Link
      to={`/help#${topic}`}
      className={label ? "help-link fresh" : "help-link"}
      title="How this works"
      aria-label="How this works"
      onClick={() => markHelpSeen(topic)}
    >
      ?{label && <span aria-hidden="true">How this works</span>}
    </Link>
  );
}
