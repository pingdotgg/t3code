import { assert, it } from "@effect/vitest";

import { serverArenaEnvironment } from "./mallocArenas.ts";

it("caps the server's malloc arenas on Linux unless the environment already sets them", () => {
  assert.deepEqual(serverArenaEnvironment({}, "linux"), {
    MALLOC_ARENA_MAX: "8",
    T3_MALLOC_ARENA_DEFAULT: "1",
  });
  assert.deepEqual(serverArenaEnvironment({ MALLOC_ARENA_MAX: "2" }, "linux"), {});
  assert.deepEqual(serverArenaEnvironment({}, "darwin"), {});
});
