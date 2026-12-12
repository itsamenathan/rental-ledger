import { expect, it, vi } from "vite-plus/test";
import { countOfflineChanges, listOutbox } from "./outbox.ts";

it("counts offline work across portfolios for sign-out while keeping the list scoped", async () => {
  const rows = [
    { user_id: 1, portfolio_id: 2 },
    { user_id: 1, portfolio_id: 3 },
    { user_id: 1 },
    { user_id: 2, portfolio_id: 2 },
  ];
  const transaction = () => {
    const tx = { objectStore: () => ({ getAll: () => ({ result: rows }) }), oncomplete: () => {} };
    queueMicrotask(() => tx.oncomplete());
    return tx;
  };
  vi.stubGlobal("indexedDB", {
    open: () => {
      const request = { result: { transaction }, onsuccess: () => {} };
      queueMicrotask(() => request.onsuccess());
      return request;
    },
  });
  try {
    expect(await countOfflineChanges(1)).toBe(3);
    expect(await countOfflineChanges(2)).toBe(1);
    expect(await countOfflineChanges(3)).toBe(0);
    expect(await listOutbox(1)).toEqual([]);
  } finally {
    vi.unstubAllGlobals();
  }
});
