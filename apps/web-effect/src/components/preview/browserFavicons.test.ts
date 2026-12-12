import { assert, describe, it } from "@effect/vitest";

import { faviconFor, faviconsFromFile, recordFavicon } from "./browserFavicons.ts";

const png = (tag: string) => `data:image/png;base64,${tag}AAA`;
const NOW = 2_000_000;

describe("apps/web's captured favicons", () => {
  it("are read from its file: the legacy `local` host renamed, aliases kept, junk dropped", () => {
    // As apps/web's browserFaviconStore persists it (version 1).
    const byKey = faviconsFromFile(
      JSON.stringify({
        state: {
          byKey: {
            "env:p http://local:5173": { dataUrl: png("a"), capturedAt: 10 },
            "env:p http://localhost:3000": {
              dataUrl: png("b"),
              capturedAt: 20,
              aliases: ["192.168.1.5", "Not A Host"],
            },
            "env:p https://example.com/path": { dataUrl: png("c"), capturedAt: 30 },
            "env:p http://localhost:4000": { dataUrl: "data:image/svg+xml,<svg/>", capturedAt: 1 },
            "env:p http://localhost:4001": { dataUrl: png("d"), capturedAt: NOW + 10_000_000 },
          },
        },
        version: 1,
      }),
      NOW,
    );
    assert.deepStrictEqual(byKey, {
      "env:p http://localhost:5173": { dataUrl: png("a"), capturedAt: 10 },
      "env:p http://localhost:3000": {
        dataUrl: png("b"),
        capturedAt: 20,
        aliases: ["192.168.1.5"],
      },
    });
    const state = { byKey, pendingByThread: {} };
    assert.strictEqual(faviconFor(state, "t", "env:p", "http://127.0.0.1:5173/x", null), png("a"));
    // A page opened at the IPv6 wildcard address shares localhost's icon.
    assert.strictEqual(faviconFor(state, "t", "env:p", "http://[::]:5173/", null), png("a"));
    // The environment's own host was kept as an alias of its localhost capture.
    assert.strictEqual(faviconFor(state, "t", "env:p", "http://192.168.1.5:3000/", null), png("b"));
    assert.isNull(faviconFor(state, "t", "env:other", "http://localhost:5173/", null));
  });

  it("a capture waits on its thread until the project is known, then lands with the next", () => {
    const empty = { byKey: {}, pendingByThread: {} };
    const first = { dataUrl: png("e"), pageUrl: "http://localhost:5173/", capturedAt: 100 };
    const waiting = recordFavicon(empty, "thread-1", null, first, NOW, null);
    assert.deepStrictEqual(waiting.byKey, {});
    // It still shows on its own thread meanwhile.
    assert.strictEqual(
      faviconFor(waiting, "thread-1", null, "http://localhost:5173/", null),
      png("e"),
    );
    const second = { dataUrl: png("f"), pageUrl: "https://example.com/", capturedAt: 200 };
    const landed = recordFavicon(waiting, "thread-1", "env:p", second, NOW, "localhost");
    assert.deepStrictEqual(Object.keys(landed.byKey).toSorted(), [
      "env:p http://localhost:5173",
      "env:p https://example.com:443",
    ]);
    assert.deepStrictEqual(landed.pendingByThread, {});
    // An older capture never replaces a newer one; a non-PNG one is never kept.
    assert.strictEqual(
      recordFavicon(landed, "thread-1", "env:p", { ...second, capturedAt: 1 }, NOW, "localhost"),
      landed,
    );
    assert.strictEqual(
      recordFavicon(
        landed,
        "thread-1",
        "env:p",
        { ...second, dataUrl: "data:,x", capturedAt: 300 },
        NOW,
        "localhost",
      ),
      landed,
    );
  });

  it("a page the environment serves on its LAN host is kept as apps/web keys it", () => {
    const empty = { byKey: {}, pendingByThread: {} };
    const capture = { dataUrl: png("g"), pageUrl: "http://192.168.1.5:5173/app", capturedAt: 100 };
    // Until this device knows the host it reaches the environment at, the capture waits.
    const waiting = recordFavicon(empty, "thread-1", "env:p", capture, NOW, null);
    assert.deepStrictEqual(waiting.byKey, {});
    // apps/web's faviconStorageLocation: `localhost` with the LAN host as an alias.
    const landed = recordFavicon(
      waiting,
      "thread-1",
      "env:p",
      { ...capture, capturedAt: 150 },
      NOW,
      "192.168.1.5",
    );
    assert.deepStrictEqual(landed.byKey, {
      "env:p http://localhost:5173": {
        dataUrl: png("g"),
        capturedAt: 150,
        aliases: ["192.168.1.5"],
      },
    });
    assert.deepStrictEqual(landed.pendingByThread, {});
    // Found by the LAN address whether or not the host is known, and by loopback.
    assert.strictEqual(
      faviconFor(landed, "t", "env:p", "http://192.168.1.5:5173/", "192.168.1.5"),
      png("g"),
    );
    assert.strictEqual(
      faviconFor(landed, "t", "env:p", "http://192.168.1.5:5173/", null),
      png("g"),
    );
    assert.strictEqual(faviconFor(landed, "t", "env:p", "http://127.0.0.1:5173/", null), png("g"));
  });
});
