import {
  createProjectFaviconCache,
  type ProjectFaviconEntry,
} from "@t3tools/client-runtime/project-favicon-cache";
import { EnvironmentId } from "@t3tools/contracts";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Stream from "effect/Stream";

import { cachedProjectFavicon } from "./projectFaviconCache.ts";

const environmentId = EnvironmentId.make("env-1");
const target = { environmentId, cwd: "/repo", faviconPath: null };
const SAVED = "data:image/png;base64,c2F2ZWQ=";
const FRESH = "data:image/png;base64,ZnJlc2g=";

const saved: ProjectFaviconEntry = {
  environmentId,
  cwd: "/repo",
  faviconPath: null,
  revision: "older",
  dataUrl: SAVED,
};

const makeCache = (options: { readonly failFirstList?: boolean } = {}) => {
  let lists = 0;
  const puts: Array<ProjectFaviconEntry> = [];
  const cache = createProjectFaviconCache({
    storage: {
      list: async () => {
        lists += 1;
        if (options.failFirstList === true && lists === 1) throw new Error("blocked");
        return [saved];
      },
      put: async (_key, entry) => {
        puts.push(entry);
      },
      remove: async () => {},
    },
    load: async () => FRESH,
  });
  return { cache, puts };
};

// The server has not answered yet: its URL stream starts at null and stays there.
const unanswered = Stream.concat(Stream.make(null), Stream.never);

it.effect("shows the saved icon before the server answers, as apps/web (#51825)", () =>
  Effect.gen(function* () {
    const { cache } = makeCache();
    const first = yield* Stream.runHead(cachedProjectFavicon(cache, target, unanswered));
    assert.deepStrictEqual(first._tag === "Some" ? first.value : null, SAVED);
  }),
);

it.effect("shows the saved icon after a failed first read of the cache (#51825)", () =>
  Effect.gen(function* () {
    const { cache } = makeCache({ failFirstList: true });
    const first = yield* Stream.runHead(cachedProjectFavicon(cache, target, unanswered));
    assert.deepStrictEqual(first._tag === "Some" ? first.value : null, SAVED);
  }),
);

it.effect("replaces the saved icon with the server's, saved for the next load", () =>
  Effect.gen(function* () {
    const { cache, puts } = makeCache();
    const shown = yield* Stream.runCollect(
      cachedProjectFavicon(
        cache,
        target,
        Stream.make(null, "https://host/api/project-favicon?cwd=%2Frepo"),
      ),
    );
    assert.deepStrictEqual(shown, [SAVED, FRESH]);
    yield* Effect.promise(() => cache.flush());
    assert.deepStrictEqual(
      puts.map((entry) => entry.dataUrl),
      [FRESH],
    );
  }),
);
