import { assert, describe, it } from "@effect/vitest";

import { recentEntries, recordVisit } from "./browserHistory.ts";
import { sortPreviewServers } from "./previewServers.ts";

describe("blank browser tab", () => {
  it("lists a revisited page once, newest first, without its credentials", () => {
    const history = recordVisit(
      recordVisit(recordVisit([], "http://localhost:3000/", 1), "https://example.com/a", 2),
      "http://user:secret@localhost:3000/",
      3,
    );
    assert.deepStrictEqual(
      recentEntries(history).map((entry) => entry.url),
      ["http://localhost:3000/", "https://example.com/a"],
    );
  });

  it("lists the servers a project script previews before the others", () => {
    const server = (port: number) => ({
      host: "127.0.0.1",
      port,
      url: `http://127.0.0.1:${port}/`,
      pid: port,
      processName: null,
      terminal: null,
    });
    const sorted = sortPreviewServers(
      [server(3000), server(8080), server(5173)],
      ["http://localhost:8080/app"],
    );
    assert.deepStrictEqual(
      sorted.map((entry) => entry.port),
      [8080, 3000, 5173],
    );
  });
});
