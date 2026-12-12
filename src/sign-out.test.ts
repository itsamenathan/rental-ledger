import { afterEach, expect, it, vi } from "vite-plus/test";
import { api } from "./api.ts";
import { countOfflineChanges } from "./outbox.ts";
import { signOut } from "./sign-out.ts";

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
  expect(await signOut(7, cancel)).toBe(false);
  expect(await signOut(7, cancel)).toBe(false);
  expect(cancel).toHaveBeenCalledTimes(2);
  expect(api).not.toHaveBeenCalled();
  expect(remove).not.toHaveBeenCalled();
});

it.each([0, 1])("signs out once with %i changes and clears only the API cache", async (n) => {
  vi.stubGlobal("caches", { delete: remove.mockResolvedValue(true) });
  vi.mocked(countOfflineChanges).mockResolvedValue(n);
  const confirm = vi.fn(async () => true);
  expect(await signOut(7, confirm)).toBe(true);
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
