import { useEffect, useEffectEvent, useRef, useState } from "react";
import { createPortal } from "react-dom";

export interface ViewerItem {
  key: string;
  name: string;
  /** A picture to show: the image itself, or a PDF's first page. */
  image: string | null;
  /** The file itself, when it can be opened. */
  href: string | null;
  pdf: boolean;
}

/** How far a finger has to travel sideways to change receipts. */
const SWIPE = 50;

/**
 * A form's receipts full screen, one at a time: ‹ ›, the arrow keys or a swipe move between them; tapping the picture
 * zooms. A native dialog, so focus stays inside it and returns to the thumbnail afterwards.
 */
export default function ReceiptViewer({
  items,
  start,
  onClose,
}: {
  items: ViewerItem[];
  start: number;
  onClose: () => void;
}) {
  const [index, setIndex] = useState(start);
  const [zoomed, setZoomed] = useState(false);
  const [broken, setBroken] = useState<string | null>(null);
  const dialogRef = useRef<HTMLDialogElement>(null);
  const closeRef = useRef<HTMLButtonElement>(null);
  const touch = useRef<{ x: number; y: number } | null>(null);
  const item = items[index]!;
  const many = items.length > 1;

  const step = (by: number) => {
    const next = index + by;
    if (next < 0 || next >= items.length) return;
    setIndex(next);
    setZoomed(false);
  };

  const onKey = useEffectEvent((e: KeyboardEvent) => {
    if (e.key !== "Escape" && e.key !== "ArrowLeft" && e.key !== "ArrowRight") return;
    e.preventDefault();
    // The edit window behind closes on Escape too, and would lose what was typed.
    e.stopPropagation();
    if (e.key === "Escape") onClose();
    else step(e.key === "ArrowLeft" ? -1 : 1);
  });
  useEffect(() => {
    const dialog = dialogRef.current!;
    const opener = document.activeElement as HTMLElement | null;
    dialog.showModal();
    closeRef.current?.focus();
    const listen = (e: KeyboardEvent) => onKey(e);
    window.addEventListener("keydown", listen, true);
    return () => {
      window.removeEventListener("keydown", listen, true);
      dialog.close();
      opener?.focus(); // the dialog is already out of the page by now, so it can't hand focus back itself
    };
  }, []);

  return createPortal(
    <dialog
      ref={dialogRef}
      className="viewer"
      aria-label={`Receipt ${item.name}`}
      onCancel={(e) => {
        e.preventDefault();
        onClose();
      }}
    >
      <div className="viewer-head">
        <span className="viewer-name">{item.name}</span>
        {many && (
          <span className="viewer-count" aria-live="polite">
            {index + 1} / {items.length}
          </span>
        )}
        {item.href && (
          <a className="viewer-btn" href={item.href} target="_blank" rel="noreferrer">
            {item.pdf ? "Open PDF" : "Open file"}
          </a>
        )}
        <button ref={closeRef} type="button" className="viewer-btn" onClick={onClose} aria-label="Close receipt">
          ×
        </button>
      </div>
      <div
        className={`viewer-stage ${zoomed ? "zoomed" : ""}`}
        onTouchStart={(e) => {
          const t = e.touches[0]!;
          touch.current = e.touches.length === 1 ? { x: t.clientX, y: t.clientY } : null;
        }}
        onTouchEnd={(e) => {
          const from = touch.current;
          touch.current = null;
          if (!from || zoomed) return;
          const dx = e.changedTouches[0]!.clientX - from.x;
          const dy = e.changedTouches[0]!.clientY - from.y;
          if (Math.abs(dx) > SWIPE && Math.abs(dx) > Math.abs(dy)) step(dx < 0 ? 1 : -1);
        }}
      >
        {item.image && broken !== item.key ? (
          <img
            key={item.key}
            src={item.image}
            alt={item.name}
            onClick={() => setZoomed((z) => !z)}
            onError={() => setBroken(item.key)}
          />
        ) : (
          <p>No picture of this file here.{item.href ? " Use the button above to open it." : ""}</p>
        )}
      </div>
      {item.pdf && item.image && <p className="viewer-note">First page. Open PDF shows every page.</p>}
      {many && (
        <>
          <button
            type="button"
            className="viewer-btn viewer-prev"
            onClick={() => step(-1)}
            disabled={index === 0}
            aria-label="Previous receipt"
          >
            ‹
          </button>
          <button
            type="button"
            className="viewer-btn viewer-next"
            onClick={() => step(1)}
            disabled={index === items.length - 1}
            aria-label="Next receipt"
          >
            ›
          </button>
        </>
      )}
    </dialog>,
    document.body,
  );
}
