import { useEffect, useRef, useState } from "react";
import { Link, useNavigate, useSearchParams } from "react-router";
import HelpLink from "../components/HelpLink.tsx";
import { qs, type Allocation, type Transaction, type TxList } from "../api.ts";
import TxForm from "../components/TxForm.tsx";
import type { TxPrefill } from "../entry-draft.ts";
import TxEditModal from "../components/TxEditModal.tsx";
import { OutboxList } from "../components/Outbox.tsx";
import { TxRow, type RowCtx } from "../components/TxRows.tsx";
import { money, thisMonth } from "../format.ts";
import { txParts } from "../month-view.ts";
import { useApi, usePendingByEntry, useSession, useToast, useScopedPath } from "../hooks.ts";

export default function AddEntry() {
  // Some phone browsers shrink only the visual viewport when the keyboard opens.
  const formCard = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const viewport = window.visualViewport;
    if (!viewport) return;
    const placeActions = () => {
      const inset = viewport.scale === 1 ? Math.max(0, window.innerHeight - viewport.height - viewport.offsetTop) : 0;
      formCard.current?.style.setProperty("--keyboard-inset", `${inset}px`);
    };
    placeActions();
    viewport.addEventListener("resize", placeActions);
    viewport.addEventListener("scroll", placeActions);
    return () => {
      viewport.removeEventListener("resize", placeActions);
      viewport.removeEventListener("scroll", placeActions);
    };
  }, []);
  const scoped = useScopedPath();
  const [added, setAdded] = useState<Transaction[]>([]);
  const [editing, setEditing] = useState<number | null>(null);
  // Bumped when an entry opened from the duplicate warning changes, so the warning asks again.
  const [duplicatesRev, setDuplicatesRev] = useState(0);
  const toast = useToast();
  const navigate = useNavigate();
  // Links like /add?category_id=3&amount=69.95&date=2026-08-01 (from a missing recurring bill) pre-fill the form.
  const [params] = useSearchParams();
  const num = (k: string) => (params.get(k) ? Number(params.get(k)) : undefined);
  const prefill: TxPrefill = {
    kind: (params.get("kind") as TxPrefill["kind"]) ?? undefined,
    amount: num("amount"),
    date: params.get("date") ?? undefined,
    category_id: num("category_id"),
    vendor: params.get("vendor") ?? undefined,
    subcategory: params.get("subcategory") ?? undefined,
    allocation: params.has("allocation") ? ((params.get("allocation") || null) as Allocation) : undefined,
    description: params.get("description") ?? undefined,
    recurring_id: num("recurring_id"),
  };
  const back = params.get("back");
  // The saved rows read back from the list (it adds needs_receipt and shows later edits), newest first. While it
  // loads, the copy the save returned stands in; once it has answered, an entry it no longer has was deleted.
  // `property=all`, not the page's property: an entry can be saved to another one (More → Property).
  const list = useApi<TxList>(
    added.length ? `transactions${qs({ ids: added.map((t) => t.id).join(","), property: "all", limit: 500 })}` : null,
  );
  const fresh = new Map(list.data?.items.map((t) => [t.id, t]));
  const settled = list.data && !list.loading;
  const addedRows = added.flatMap((t) => {
    const row = fresh.get(t.id);
    return row ? [row] : settled ? [] : [t];
  });
  const { canWrite } = useSession();
  const pending = usePendingByEntry();
  const ctx: RowCtx = {
    canWrite,
    showProperty: false,
    onOpen: setEditing,
    onChanged: () => void list.reload(),
    pending,
  };

  const returnTo = scoped(back?.startsWith("/") ? back : "/transactions");
  const shortcuts = (
    <div className="head-actions">
      <Link to={scoped(`/months/${thisMonth()}?record=1`)} className="btn">
        Record this month's payments
      </Link>
      <Link to={scoped("/import")} className="btn">
        Import CSV
      </Link>
    </div>
  );
  return (
    <div className="page narrow add-page">
      <header className="page-head">
        <Link className="link add-mobile" to={returnTo}>
          Cancel
        </Link>
        <h1>
          Add transaction <HelpLink topic="entries" />
        </h1>
        <div className="add-desktop">{shortcuts}</div>
        <details className="add-mobile">
          <summary className="link">Other ways to add</summary>
          {shortcuts}
        </details>
      </header>
      <div className="card add-form" ref={formCard}>
        <TxForm
          key={params.toString()}
          prefill={prefill}
          onSaved={(t, { another }) => {
            setAdded((a) => [t, ...a]);
            toast({ text: `Saved ${txParts(t).main} ${money(Math.abs(t.amount))}`, kind: "ok" });
            if (!another) void navigate(returnTo);
          }}
          onQueued={(text) => toast({ text, kind: "ok" })}
          onOpenEntry={setEditing}
          duplicatesRev={duplicatesRev}
        />
      </div>
      {addedRows.length > 0 && (
        <section className="card">
          <h2>Added just now</h2>
          <ul className="tx-mini tx-flat">
            {addedRows.map((t) => (
              <TxRow key={t.id} t={t} ctx={ctx} withCategory />
            ))}
          </ul>
        </section>
      )}
      <OutboxList />
      {editing && (
        <TxEditModal
          id={editing}
          initial={added.find((t) => t.id === editing)}
          onClose={() => setEditing(null)}
          onChanged={() => {
            void list.reload();
            setDuplicatesRev((n) => n + 1);
          }}
        />
      )}
    </div>
  );
}
