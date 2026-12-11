import { Link } from "react-router";
import { useScopedPath } from "../hooks.ts";

/**
 * The yellow line at the top of a page that sends people to To do: "To do: 1 flagged transaction · 2 recurring
 * transactions to check →". Every page that points at To do uses this one, with only the items about that page.
 */
export default function TodoBanner({ items }: { items: (string | false | null | undefined)[] }) {
  const scoped = useScopedPath();
  const shown = items.filter(Boolean);
  if (!shown.length) return null;
  return (
    <Link to={scoped("/todo")} className="alert warn link-alert">
      <strong>To do:</strong> {shown.join(" · ")} →
    </Link>
  );
}
