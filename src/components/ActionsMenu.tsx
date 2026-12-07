import { useEffect, useRef, useState, type ReactNode } from "react";

/**
 * "⋯": a row's less-used actions, so a long list shows one or two buttons per row instead of five. Put each action
 * in as a `<button>` or `<a>` (class `menu-item`, plus `danger` for removing something); a click on one closes it.
 */
export default function ActionsMenu({ label, children }: { label: string; children: ReactNode }) {
  const [open, setOpen] = useState(false);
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
  return (
    <div className="actions-menu" ref={box}>
      <button
        type="button"
        className="btn small"
        aria-label={label}
        title={label}
        aria-haspopup="menu"
        aria-expanded={open}
        onClick={() => setOpen((o) => !o)}
      >
        ⋯
      </button>
      {open && (
        <div
          className="actions-menu-pop"
          role="menu"
          onClick={(e) => (e.target as HTMLElement).closest(".menu-item") && setOpen(false)}
        >
          {children}
        </div>
      )}
    </div>
  );
}
