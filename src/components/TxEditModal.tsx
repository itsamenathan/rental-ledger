import type { transactionDetail } from "../../server/services/attachments.ts";
import { api, ApiError, type Transaction } from "../api.ts";
import { fmtDate, money } from "../format.ts";
import { useState } from "react";
import { useApi, useSession, useToast } from "../hooks.ts";
import { Modal } from "../lib.tsx";
import { enqueueDelete, isUnreachable, SAVE_TIMEOUT_MS, timeout } from "../outbox.ts";
import TxForm from "./TxForm.tsx";
import { feePayout, grossLabel, txParts, type PayoutLine } from "../month-view.ts";

/**
 * Load a transaction and edit it in a dialog. Deleting offers an undo toast. With no connection, the last copy the
 * app saw (`initial`, e.g. the list row) is used, and edits/deletes wait on this device until it reconnects.
 */
export default function TxEditModal({
  id: opened,
  initial: openedInitial,
  onClose,
  onChanged,
}: {
  id: number;
  initial?: Transaction;
  onClose: () => void;
  onChanged: () => void;
}) {
  // A linked entry (e.g. a deposit's Stripe or Airbnb fee) opens in the same dialog.
  const [id, setId] = useState(opened);
  const initial = id === opened ? openedInitial : undefined;
  const loaded = useApi<ReturnType<typeof transactionDetail>>(`transactions/${id}`);
  const { canWrite, user } = useSession();
  const toast = useToast();
  // After opening a linked entry, the previous one's data stays until the new answer arrives: never edit with it.
  const current = loaded.dataPath === `transactions/${id}` ? loaded.data : null;
  const fallback = !current && loaded.error && initial ? { ...initial, attachments: [] } : null;
  const data = current ?? fallback;
  const error = data ? null : loaded.error;
  const label = data ? `${txParts(data).main} · ${money(data.amount)}` : "";

  const queued = (text: string) => {
    toast({ text, kind: "ok" });
    onChanged();
    onClose();
  };

  const del = async () => {
    let pairDeleted = false;
    let withFees = false;
    try {
      const guard = data ? `?expected_updated_at=${encodeURIComponent(data.updated_at)}` : "";
      const r = await api<{ partner_id?: number; linked_ids?: number[] }>(`transactions/${id}${guard}`, {
        method: "DELETE",
        signal: timeout(SAVE_TIMEOUT_MS),
      });
      pairDeleted = r.partner_id != null;
      withFees = !!r.linked_ids?.length;
    } catch (err) {
      if (!data || !isUnreachable(err)) {
        const text =
          err instanceof ApiError && err.status === 409
            ? "This transaction was changed since you opened it. Close and reopen it before deleting."
            : (err as Error).message;
        toast({ text, kind: "error" });
        return;
      }
      const { attachments: _a, ...base } = data;
      await enqueueDelete({ userId: user.id, base, label });
      queued(`No connection: deleting ${label} will sync when you're back online`);
      return;
    }
    onChanged();
    onClose();
    toast({
      // A payout fee and its add-back go together, and with their deposit (Undo restores them all).
      text: pairDeleted
        ? "Fee and its add-back deleted"
        : withFees
          ? "Deposit and its fee transactions deleted"
          : "Transaction deleted",
      kind: "ok",
      action: {
        label: "Undo",
        run: () => void api(`transactions/${id}/restore`, { method: "POST" }).then(onChanged),
      },
    });
  };

  return (
    <Modal title={`Edit #${id}`} onClose={onClose}>
      {error && <div className="alert error">{error}</div>}
      {fallback && (
        <div className="alert warn">
          Can't reach the server, so this is the last copy on this device (receipts aren't shown). Changes are saved
          here and sync when you're back online.
        </div>
      )}
      {!data ? (
        <p className="muted">Loading…</p>
      ) : canWrite ? (
        <TxForm
          key={`${id}-${fallback ? "offline" : "online"}`}
          existing={data}
          onSaved={() => {
            toast({ text: "Saved", kind: "ok" });
            onChanged();
            onClose();
          }}
          onQueued={queued}
          onDelete={() => void del()}
          extra={
            <>
              {" "}
              <LinkedPanel t={data} onOpen={setId} />
              {!!current?.usage.length && (
                <section className="linked-panel">
                  <h3>Goes with a utility bill</h3>
                  {current.usage.map((x) => (
                    <p key={x.month + x.name}>
                      {x.month} · {x.name}
                    </p>
                  ))}
                </section>
              )}
            </>
          }
        />
      ) : (
        <pre className="readonly">{JSON.stringify(data, null, 2)}</pre>
      )}
    </Modal>
  );
}

/**
 * The entries this one belongs with, read-only. A Stripe or Airbnb payout shows as its breakdown (the gross, the fee,
 * the deposit, the fee added back), the same from all three entries; any line opens that entry here.
 */
function LinkedPanel({ t, onOpen }: { t: Transaction; onOpen: (id: number) => void }) {
  const p = feePayout(t);
  if (p) {
    const row = (label: string, line: PayoutLine | null, note?: string) =>
      line && (
        <li className={line.id === t.id ? "current" : ""}>
          {line.id === t.id ? (
            <span className="lp-label">{label}</span>
          ) : (
            <button type="button" className="link lp-label" onClick={() => onOpen(line.id)}>
              {label}
            </button>
          )}
          <span className="lp-amount">{money(line.amount)}</span>
          <span className="lp-where muted small">
            {line.id === t.id
              ? "this transaction"
              : (note ?? [line.category, line.subcategory].filter(Boolean).join(" › "))}
          </span>
        </li>
      );
    return (
      <section className="linked-panel">
        <h3>
          {p.provider} payout · {fmtDate(p.deposit.date)}
        </h3>
        <ul>
          <li>
            <span className="lp-label">
              {p.afterRefund
                ? "After a refund, before fees"
                : p.provider === "Stripe"
                  ? "Guest paid by card"
                  : "Earned before fees"}
            </span>
            <span className="lp-amount">{money(p.gross)}</span>
            <span className="lp-where" />
          </li>
          {row(`${p.provider} fee`, p.fee)}
          {row("Deposited to the bank", p.deposit, `${p.deposit.name} · ${p.deposit.category}`)}
          {row("Fee added back to income", p.addBack)}
        </ul>
        <p className="muted small">
          Income on your books is the {money(p.gross)} {grossLabel(p)}; the {money(-p.fee.amount)} fee is an expense.
        </p>
      </section>
    );
  }
  const links = t.links ?? [];
  if (!links.length) return null;
  return (
    <section className="linked-panel">
      <h3>Goes with</h3>
      <ul>
        {links.map((l) => (
          <li key={l.id}>
            <button type="button" className="link lp-label" onClick={() => onOpen(l.id)}>
              {txParts(l).main}
            </button>
            <span className="lp-amount">{money(l.amount)}</span>
            <span className="lp-where muted small">{fmtDate(l.date)}</span>
          </li>
        ))}
      </ul>
    </section>
  );
}
