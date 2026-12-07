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
    assert.strictEqual(faviconFor(state, "t", "env:p", "http://127.0.0.1:5173/x"), png("a"));
    // The environment's own host was kept as an alias of its localhost capture.
    assert.strictEqual(faviconFor(state, "t", "env:p", "http://192.168.1.5:3000/"), png("b"));
    assert.isNull(faviconFor(state, "t", "env:other", "http://localhost:5173/"));
  });

  it("a capture waits on its thread until the project is known, then lands with the next", () => {
    const empty = { byKey: {}, pendingByThread: {} };
    const first = { dataUrl: png("e"), pageUrl: "http://localhost:5173/", capturedAt: 100 };
    const waiting = recordFavicon(empty, "thread-1", null, first, NOW);
    assert.deepStrictEqual(waiting.byKey, {});
    // It still shows on its own thread meanwhile.
    assert.strictEqual(faviconFor(waiting, "thread-1", null, "http://localhost:5173/"), png("e"));
    const second = { dataUrl: png("f"), pageUrl: "https://example.com/", capturedAt: 200 };
    const landed = recordFavicon(waiting, "thread-1", "env:p", second, NOW);
    assert.deepStrictEqual(Object.keys(landed.byKey).toSorted(), [
      "env:p http://localhost:5173",
      "env:p https://example.com:443",
    ]);
    assert.deepStrictEqual(landed.pendingByThread, {});
    // An older capture never replaces a newer one; a non-PNG one is never kept.
    assert.strictEqual(
      recordFavicon(landed, "thread-1", "env:p", { ...second, capturedAt: 1 }, NOW),
      landed,
    );
    assert.strictEqual(
      recordFavicon(
        landed,
        "thread-1",
        "env:p",
        { ...second, dataUrl: "data:,x", capturedAt: 300 },
        NOW,
      ),
      landed,
    );
  });
});
