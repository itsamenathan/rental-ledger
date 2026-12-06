import { Link } from "react-router";

/** A small "?" next to a page's title, opening that page's section of Help (`src/pages/Help.tsx`). */
export default function HelpLink({ topic }: { topic: string }) {
  return (
    <Link to={`/help#${topic}`} className="help-link" title="How this works" aria-label="How this works">
      ?
    </Link>
  );
}
