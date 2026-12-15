import { describe, expect, it, vi } from "vite-plus/test";
import { page } from "vite-plus/test/browser";

import { render } from "../../../test/render";
import { SiteFrame } from "./SiteFrame";

/** What a hostile prototype tries; each answer is what it got, or that it was stopped. */
const PROBE = `<!doctype html><script>
  const tried = {};
  const tryRead = (name, read) => {
    try { tried[name] = read() || "nothing"; } catch { tried[name] = "blocked"; }
  };
  tryRead("cookie", () => document.cookie);
  tryRead("storage", () => localStorage.getItem("sign-in"));
  tryRead("app storage", () => parent.localStorage.getItem("sign-in"));
  tryRead("app page", () => parent.document.body.innerHTML);
  parent.postMessage({ tried }, "*");
</script>`;

describe("SiteFrame", () => {
  it("runs in a frame that reads nothing of the app's sign-in, storage or page", async () => {
    localStorage.setItem("sign-in", "secret");
    document.cookie = "sign-in=secret; path=/";
    using _cleanup = {
      [Symbol.dispose]: () => {
        localStorage.removeItem("sign-in");
        document.cookie = "sign-in=; path=/; max-age=0";
      },
    };
    const src = URL.createObjectURL(new Blob([PROBE], { type: "text/html" }));
    using _url = { [Symbol.dispose]: () => URL.revokeObjectURL(src) };
    const reported = vi.fn();
    const listener = new AbortController();
    using _listener = { [Symbol.dispose]: () => listener.abort() };
    window.addEventListener("message", (event) => reported(event.data), {
      signal: listener.signal,
    });

    await using _screen = await render(<SiteFrame src={src} title="Prototype" />);

    await expect.element(page.getByTitle("Prototype")).toBeVisible();
    await vi.waitFor(() => expect(reported).toHaveBeenCalled());
    expect(reported).toHaveBeenCalledWith({
      tried: {
        cookie: "blocked",
        storage: "blocked",
        "app storage": "blocked",
        "app page": "blocked",
      },
    });
  });
});
