import { afterEach, expect, it, vi } from "vite-plus/test";
import { api } from "./api.ts";
import { countOfflineChanges } from "./outbox.ts";
import { clearApiCache, signOut } from "./sign-out.ts";

vi.mock("./api.ts", () => ({ api: vi.fn() }));
vi.mock("./outbox.ts", () => ({ countOfflineChanges: vi.fn() }));
const remove = vi.fn();
afterEach(() => {
  vi.resetAllMocks();
  vi.unstubAllGlobals();
});

it("keeps the session and cache on cancellation, even if storage cannot be read", async () => {
  vi.stubGlobal("caches", { delete: remove });
  vi.mocked(countOfflineChanges).mockRejectedValueOnce(new Error()).mockResolvedValueOnce(2);
  const cancel = vi.fn(async () => false);
  expect(await signOut(7, cancel)).toBe("cancelled");
  expect(await signOut(7, cancel)).toBe("cancelled");
  expect(cancel).toHaveBeenCalledTimes(2);
  expect(api).not.toHaveBeenCalled();
  expect(remove).not.toHaveBeenCalled();
});

it.each([0, 1])("signs out once with %i changes and clears only the API cache", async (n) => {
  vi.stubGlobal("caches", { delete: remove.mockResolvedValue(true) });
  vi.mocked(countOfflineChanges).mockResolvedValue(n);
  const confirm = vi.fn(async () => true);
  expect(await signOut(7, confirm)).toBe("signed-out");
  expect(confirm).toHaveBeenCalledTimes(n);
  expect(api).toHaveBeenCalledExactlyOnceWith("auth/logout", { method: "POST" });
  expect(remove).toHaveBeenCalledExactlyOnceWith("api-v1");
});

it("keeps cached data if the server cannot sign out", async () => {
  vi.stubGlobal("caches", { delete: remove });
  vi.mocked(countOfflineChanges).mockResolvedValue(0);
  vi.mocked(api).mockRejectedValue(new Error("offline"));
  await expect(signOut(7, async () => true)).rejects.toThrow("offline");
  expect(remove).not.toHaveBeenCalled();
});

it("retries local cleanup without ending another session and accepts an absent cache", async () => {
  vi.stubGlobal("caches", {
    delete: remove.mockRejectedValueOnce(new Error()).mockRejectedValueOnce(new Error()).mockResolvedValue(false),
  });
  vi.mocked(countOfflineChanges).mockResolvedValue(0);
  expect(await signOut(7, async () => true)).toBe("cleanup-failed");
  expect(await clearApiCache()).toBe(false);
  expect(await clearApiCache()).toBe(true);
  expect(api).toHaveBeenCalledTimes(1);
  expect(remove.mock.calls).toEqual([["api-v1"], ["api-v1"], ["api-v1"]]);
});

it("needs no cleanup on a browser without Cache Storage", async () => {
  vi.stubGlobal("caches", undefined);
  expect(await clearApiCache()).toBe(true);
});
