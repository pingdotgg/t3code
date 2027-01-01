import { expect } from "bun:test";
import * as Archil from "@alchemy.run/archil";
import * as Cloudflare from "@alchemy.run/cloudflare";
import * as Test from "@alchemy.run/test/Bun";
import * as Alchemy from "alchemy";
import * as Effect from "effect/Effect";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as Layer from "effect/Layer";
import Stack from "../alchemy.run.ts";

const { test, beforeAll, afterAll, deploy, destroy } = Test.make({
  providers: Layer.mergeAll(Cloudflare.providers(), Archil.providers()),
  state: Alchemy.localState(),
});

const stack = beforeAll(deploy(Stack));
afterAll.skipIf(!!process.env.NO_DESTROY)(destroy(Stack));

test(
  "a user's notes live on their own disk and a sandbox can read them",
  Effect.gen(function* () {
    const { url } = yield* stack;
    const base = url.replace(/\/+$/, "");
    // A fresh workers.dev route keeps answering Cloudflare's placeholder 404
    // from some edge locations after others already serve the Worker, so one
    // ready response doesn't mean the next request lands. Every request
    // retries through that window.
    const get = (path: string) => Test.getWhenReady(`${base}${path}`);
    // The home disk outlives the stack, so a run that failed before its last
    // step left one behind. Start from a user with no disk.
    const remove = Test.executeWhenReady(HttpClientRequest.delete(`${base}/alice`));
    expect((yield* remove).status).toBe(200);
    const ready = yield* get("/alice/notes");
    expect(ready.status).toBe(200);
    expect(yield* ready.text).toBe("");

    const post = (text: string) =>
      Test.executeWhenReady(
        HttpClientRequest.post(`${base}/alice/notes`).pipe(HttpClientRequest.bodyText(text)),
      );
    expect((yield* post("first")).status).toBe(200);
    expect((yield* post("second")).status).toBe(200);

    const notes = yield* get("/alice/notes").pipe(Effect.flatMap((r) => r.text));
    expect(notes).toBe("- first\n- second\n");

    const session = yield* get("/alice/session").pipe(Effect.flatMap((r) => r.json));
    expect((session as { fromCheckpoint: string }).fromCheckpoint).toBe("seeded");

    const count = yield* get("/alice/run").pipe(Effect.flatMap((r) => r.text));
    expect(count.trim().startsWith("2")).toBe(true);

    // The home disk outlives the stack, so the test removes the user.
    expect((yield* remove).status).toBe(200);
  }),
  { timeout: 300_000 },
);
