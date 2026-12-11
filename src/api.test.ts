import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";
import { api, SAVED_EVENT } from "./api.ts";

describe("api() and saved data", () => {
  let saved: number;
  beforeEach(() => {
    saved = 0;
    const target = new EventTarget();
    target.addEventListener(SAVED_EVENT, () => saved++);
    vi.stubGlobal("window", target);
  });
  afterEach(() => vi.unstubAllGlobals());
  const answer = (status: number) =>
    vi.stubGlobal(
      "fetch",
      async () => new Response(JSON.stringify(status < 400 ? { ok: true } : { error: "no" }), { status }),
    );

  it("announces a write that succeeded, whichever page made it", async () => {
    answer(200);
    for (const method of ["POST", "PUT", "PATCH", "DELETE"]) await api("anything", { method, json: {} });
    expect(saved).toBe(4);
  });

  it("stays quiet for reads and for writes that failed", async () => {
    answer(200);
    await api("todo");
    await api("todo", { method: "HEAD" });
    await api("auth/logout", { method: "POST" });
    answer(400);
    await expect(api("transactions", { method: "POST", json: {} })).rejects.toThrow("no");
    expect(saved).toBe(0);
  });
});
