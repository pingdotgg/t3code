import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { assert, it } from "@effect/vitest";
import type { MuseCompanyGrant } from "@t3tools/contracts/muse";
import { ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as TestClock from "effect/testing/TestClock";
import { makeCompanies } from "./MuseCompanies.ts";
import { createAttachmentId } from "../attachmentStore.ts";

const a = ProjectId.make("a"),
  b = ProjectId.make("b");
const id = ThreadId.make("test");
const task = { projectId: a, title: "Synthetic", attachments: [] };
const file = {
  type: "file" as const,
  name: "example.txt",
  id: createAttachmentId(id, "txt")!,
  sizeBytes: 4,
  mimeType: "text/plain",
};
const setup = Effect.gen(function* () {
  const companies = yield* makeCompanies("personal", [], () => Effect.void);
  const configure = Effect.fnUntraced(function* (mode: MuseCompanyGrant["mode"], files = false) {
    yield* companies.change({
      _tag: "configure",
      projectId: a,
      mode,
      files,
      revision: (yield* companies.get(a))!.revision,
    });
  });
  return { ...companies, configure };
}).pipe(Effect.provide(NodeCrypto.layer));

it.effect("keeps companies off by default and file sharing separate from text", () =>
  Effect.gen(function* () {
    const c = yield* setup;
    const fail = () => Effect.die("unexpected disclosure");
    assert.match(yield* c.run(id, task, fail).pipe(Effect.flip), /off/);
    yield* c.configure("automatic");
    assert.equal(yield* c.run(id, task, () => Effect.succeed("ok")), "ok");
    assert.match(yield* c.run(id, { ...task, projectId: b }, fail).pipe(Effect.flip), /off/);
    assert.match(
      yield* c.run(id, { ...task, attachments: [file] }, fail).pipe(Effect.flip),
      /File sharing/,
    );
    yield* c.configure("automatic", true);
    assert.equal(
      yield* c.run(id, { ...task, attachments: [file] }, () => Effect.succeed("sent")),
      "sent",
    );
    yield* c.configure("off", true);
    assert.isFalse((yield* c.get(a))!.files);
    yield* c
      .change({ _tag: "configure", projectId: a, mode: "automatic", files: true, revision: "" })
      .pipe(Effect.flip);
    assert.isNull(yield* c.get(ProjectId.make("personal")));
  }),
);

it.effect(
  "allows direct owner threads filed under a company even when company agent access is off",
  () =>
    Effect.gen(function* () {
      const c = yield* setup;
      const fail = () => Effect.die("unexpected disclosure");
      assert.match(yield* c.run(id, task, fail).pipe(Effect.flip), /off/);
      assert.equal(
        yield* c.run(id, { ...task, ownerDirect: true, attachments: [file] }, () =>
          Effect.succeed("owner-ok"),
        ),
        "owner-ok",
      );
      yield* c.configure("review");
      assert.equal(
        yield* c.run(id, { ...task, ownerDirect: true }, () => Effect.succeed("owner-direct")),
        "owner-direct",
      );
      assert.deepEqual((yield* c.get(a))!.reviews, []);
    }),
);

it.effect(
  "holds replies privately across mode changes and only releases a matching approved review",
  () =>
    Effect.gen(function* () {
      const c = yield* setup;
      for (const share of [true, false]) {
        yield* c.configure("review");
        const result = yield* c
          .run(id, task, () => Effect.succeed("private"))
          .pipe(Effect.forkChild);
        yield* TestClock.adjust(1);
        const review = (yield* c.get(a))!.reviews[0]!;
        assert.equal(review.text, "private");
        assert.deepEqual((yield* c.get(b))!.reviews, []);
        yield* c.configure("automatic");
        assert.lengthOf((yield* c.get(a))!.reviews, 1);
        const action = { _tag: "decide" as const, projectId: a, reviewId: review.id, share };
        yield* c.change({ ...action, projectId: b }).pipe(Effect.flip);
        yield* c.change(action);
        if (share) assert.equal(yield* Fiber.join(result), "private");
        else assert.match(yield* Fiber.join(result).pipe(Effect.flip), /withheld/);
        yield* c.change(action).pipe(Effect.flip);
      }
    }),
);

it.effect("interrupts active delivery on revocation and never reinstates an old request", () =>
  Effect.gen(function* () {
    const c = yield* setup;
    yield* c.configure("automatic", true);
    const ready = yield* Deferred.make<() => Promise<boolean>>();
    const result = yield* c
      .run(id, { ...task, attachments: [file] }, (authorize) =>
        Deferred.succeed(ready, authorize).pipe(Effect.andThen(Effect.never)),
      )
      .pipe(Effect.forkChild);
    const check = yield* Deferred.await(ready);
    assert.isTrue(yield* Effect.promise(check));
    yield* c.configure("automatic", false);
    yield* c.configure("automatic", true);
    assert.isFalse(yield* Effect.promise(check));
    assert.match(yield* Fiber.join(result).pipe(Effect.flip), /revoked/);
    assert.equal((yield* c.get(a))!.active, 0);
  }),
);
