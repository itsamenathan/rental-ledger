import { api } from "./api.ts";
import type { ConfirmOptions } from "./hooks.ts";
import { countOfflineChanges } from "./outbox.ts";

export async function signOut(userId: number, confirm: (options: ConfirmOptions) => Promise<boolean>) {
  const n = await countOfflineChanges(userId).catch(() => null);
  if (
    n !== 0 &&
    !(await confirm({
      title: "Sign out?",
      message:
        n === null
          ? "We couldn’t check for offline changes. Any unsynced changes will stay on this device."
          : `${n} offline ${n === 1 ? "change hasn’t" : "changes haven’t"} synced across your portfolios. Signing out leaves ${n === 1 ? "it" : "them"} on this device.`,
      confirm: "Sign out",
    }))
  )
    return false;
  await api("auth/logout", { method: "POST" });
  await globalThis.caches?.delete("api-v1").catch(() => false);
  return true;
}
