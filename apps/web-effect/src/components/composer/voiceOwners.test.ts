import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { assert, it } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";

import * as ComposerApi from "../../services/ComposerApi.ts";
import { adoptDetachedVoice, ComposerMessage, takeInVoiceText } from "../Composer.ts";
import { type VoiceOwner, VoiceOwners } from "./voiceOwners.ts";

it.effect(
  "a transcript that lands as its composer leaves, before cleanup starts, goes on to the indicator",
  () =>
    Effect.gen(function* () {
      const owners = yield* VoiceOwners;
      const key = "draft:left-between";
      const owner: VoiceOwner = {
        key,
        thread: null,
        label: null,
        voice: "transcribing",
        error: null,
        target: { _tag: "Prompt" },
        transcript: null,
        presented: true,
        detached: false,
      };
      const claim = yield* Effect.forkDetach(Stream.runDrain(owners.claim(owner, Stream.empty)));
      const draft = yield* Effect.forkDetach(
        Stream.runDrain(owners.draft(key, Effect.succeed(false))),
      );
      yield* Effect.yieldNow;
      assert.strictEqual(
        yield* owners.transcribe(key, "transcription", Effect.succeed("hello world")),
        "hello world",
      );
      // The composer leaves before it takes the transcript in.
      yield* Fiber.interrupt(claim);
      yield* Fiber.interrupt(draft);
      const left = yield* Stream.runHead(owners.owner);
      assert.isTrue(Option.getOrNull(left)?.detached);
      const job = yield* owners.takeJob(key);
      assert.strictEqual(job?.stage, "transcription");
      assert.strictEqual(job === null ? null : yield* job.text, "hello world");
      yield* owners.endDetached(key);
    }).pipe(Effect.provideService(VoiceOwners, VoiceOwners.defaultValue())),
);

it.effect(
  "a transcript its composer takes in settles the job with it, so leaving at once hands nothing on",
  () =>
    Effect.gen(function* () {
      const owners = yield* VoiceOwners;
      const key = "draft:took-in";
      const owner: VoiceOwner = {
        key,
        thread: null,
        label: null,
        voice: "transcribing",
        error: null,
        target: { _tag: "Prompt" },
        transcript: null,
        presented: true,
        detached: false,
      };
      const claim = yield* Effect.forkDetach(Stream.runDrain(owners.claim(owner, Stream.empty)));
      const draft = yield* Effect.forkDetach(
        Stream.runDrain(owners.draft(key, Effect.succeed(false))),
      );
      yield* Effect.yieldNow;
      const text = yield* owners.transcribe(key, "transcription", Effect.succeed("hello world"));
      // The message the composer's update adds the text with, as its Stop command ends.
      const message = yield* takeInVoiceText(
        key,
        ComposerMessage.SucceededStopVoice({ text, cleanUp: false }),
      );
      assert.strictEqual(message._tag, "SucceededStopVoice");
      // The composer leaves before any later step of its own could run.
      yield* Fiber.interrupt(claim);
      yield* Fiber.interrupt(draft);
      assert.isNull(Option.getOrNull(yield* Stream.runHead(owners.owner)));
      assert.isNull(yield* owners.takeJob(key));
    }).pipe(Effect.provideService(VoiceOwners, VoiceOwners.defaultValue())),
);

it.effect(
  "a cleanup that fails as its composer leaves still hands the original transcript on",
  () =>
    Effect.gen(function* () {
      const owners = yield* VoiceOwners;
      const key = "draft:cleanup-failed";
      const owner: VoiceOwner = {
        key,
        thread: null,
        label: null,
        voice: "cleaning",
        error: null,
        target: { _tag: "Prompt" },
        transcript: "hello world",
        presented: true,
        detached: false,
      };
      const leave = Effect.gen(function* () {
        const claim = yield* Effect.forkDetach(Stream.runDrain(owners.claim(owner, Stream.empty)));
        const draft = yield* Effect.forkDetach(
          Stream.runDrain(owners.draft(key, Effect.succeed(false))),
        );
        yield* Effect.yieldNow;
        return Effect.andThen(Fiber.interrupt(claim), Fiber.interrupt(draft));
      });
      const failing = Effect.fail(
        new ComposerApi.VoiceCaptureError({ stage: "transcribe", cause: "offline" }),
      );
      // The cleanup fails, and the composer leaves before its update takes the failure in.
      const left = yield* leave;
      yield* Effect.exit(owners.transcribe(key, "cleanup", failing));
      yield* left;
      assert.strictEqual(Option.getOrNull(yield* Stream.runHead(owners.owner))?.detached, true);
      const job = yield* owners.takeJob(key);
      assert.strictEqual(job?.stage, "cleanup");
      yield* owners.endDetached(key);
      // Taken in, the failure settles the job, so leaving then hands nothing on.
      const stays = yield* leave;
      yield* Effect.exit(owners.transcribe(key, "cleanup", failing));
      const message = yield* takeInVoiceText(key, ComposerMessage.FailedCleanUpVoice());
      assert.strictEqual(message._tag, "FailedCleanUpVoice");
      yield* stays;
      assert.isNull(yield* owners.takeJob(key));
    }).pipe(Effect.provideService(VoiceOwners, VoiceOwners.defaultValue())),
);

const recordingOwner = (key: string): VoiceOwner => ({
  key,
  thread: null,
  label: null,
  voice: "recording",
  error: null,
  target: { _tag: "Prompt" },
  transcript: null,
  presented: true,
  detached: false,
  raw: { environmentId: EnvironmentId.make("local") },
});

/** A raw recording whose draft's composer left while it recorded, so the indicator holds it. */
const detachRecording = Effect.fn("detachRecording")(function* (key: string) {
  const owners = yield* VoiceOwners;
  const claim = yield* Effect.forkDetach(
    Stream.runDrain(owners.claim(recordingOwner(key), Stream.empty)),
  );
  const draft = yield* Effect.forkDetach(Stream.runDrain(owners.draft(key, Effect.succeed(true))));
  yield* Effect.yieldNow;
  yield* Fiber.interrupt(claim);
  yield* Fiber.interrupt(draft);
  assert.isTrue(yield* owners.recordingDetached(key));
});

it.effect(
  "a raw recording the indicator stops while its returning composer loads the draft attaches once and leaves the mic idle, as apps/web",
  () =>
    Effect.gen(function* () {
      const owners = yield* VoiceOwners;
      const key = "draft:came-back";
      yield* detachRecording(key);
      // The composer comes back and starts loading its draft to take the recording back.
      const loaded = yield* Deferred.make<void>();
      const adopting = yield* Effect.forkDetach(
        adoptDetachedVoice(key, true, Deferred.await(loaded).pipe(Effect.as(Option.none()))),
      );
      yield* Effect.yieldNow;
      // The indicator stops it first: its recording attaches through the indicator.
      yield* owners.endDetached(key);
      yield* Deferred.succeed(loaded, undefined);
      assert.isNull(yield* Fiber.join(adopting));
    }).pipe(Effect.provideService(VoiceOwners, VoiceOwners.defaultValue())),
);

it.effect("a returning composer takes back its draft's raw recording still under way", () =>
  Effect.gen(function* () {
    const key = "draft:still-recording";
    yield* detachRecording(key);
    const message = yield* adoptDetachedVoice(key, true, Effect.succeedNone);
    assert.strictEqual(message?._tag, "AdoptedVoice");
  }).pipe(Effect.provideService(VoiceOwners, VoiceOwners.defaultValue())),
);
