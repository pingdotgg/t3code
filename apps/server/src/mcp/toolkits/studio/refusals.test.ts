import type { StudioTabStatus } from "@t3tools/contracts/studio";
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Stream from "effect/Stream";

import {
  StudioAutomationError,
  type StudioAutomationBroker,
  type StudioAutomationInvokeInput,
} from "../../../studio/StudioAutomationBroker.ts";
import { openApp, runCommand } from "./handlers.ts";

const refusal = (message: string) =>
  Effect.fail(new StudioAutomationError({ reason: "app-error", message }));

/** A SoundCraft window: `engine.execute` answers `run`, the reads answer from `reads`. */
const soundcraft = (
  run: (input: StudioAutomationInvokeInput) => Effect.Effect<unknown, StudioAutomationError>,
  reads: Partial<Record<string, Effect.Effect<unknown, StudioAutomationError>>> = {},
) => {
  const calls: Array<StudioAutomationInvokeInput> = [];
  const broker: StudioAutomationBroker["Service"] = {
    connect: () => Stream.empty,
    report: () => Effect.void,
    respond: () => Effect.void,
    invoke: (input) => {
      calls.push(input);
      if (input.method === "engine.execute") return run(input);
      return reads[input.method ?? ""] ?? refusal(`unknown method ${input.method}`);
    },
    hosts: Effect.succeed([]),
  };
  return { broker, calls };
};

const catalog = Effect.succeed([
  { id: "event.tempo", params: "{bpm, at?}" },
  { id: "event.tempo_constant", params: "{bpm, start?, end?}" },
  { id: "track.new", params: "{name?, kind?}" },
]);

const refused = (
  broker: StudioAutomationBroker["Service"],
  input: Parameters<typeof runCommand>[2],
) => runCommand(broker, "t", input).pipe(Effect.flip);

describe("Studio refusals", () => {
  it.effect("names the closest real commands for an unknown id, with one catalog read", () =>
    Effect.gen(function* () {
      const { broker, calls } = soundcraft(() => refusal("unknown command `tempo.set`"), {
        "engine.commands": catalog,
      });
      const error = yield* refused(broker, {
        command: "tempo.set",
        params: { bpm: 120 },
        appId: "soundcraft",
      });
      expect(error.reason).toBe("app-error");
      expect(error.message).toBe(
        "The app refused: unknown command `tempo.set`. Closest listed commands: event.tempo {bpm, at?}; event.tempo_constant {bpm, start?, end?}.",
      );
      expect(calls.map((call) => [call.method, call.expectAppId])).toEqual([
        ["engine.execute", "soundcraft"],
        ["engine.commands", "soundcraft"],
      ]);
      expect(calls[1]?.timeoutMs).toBeLessThanOrEqual(5_000);
    }),
  );

  it.effect("keeps the app's own guidance and reads nothing more when it has some", () =>
    Effect.gen(function* () {
      for (const message of [
        "unknown command `track.ad`; did you mean `track.add`?",
        "wavetable_synth has no preset 'big_lead'; available: stacked_saw_lead, vowel_lead",
        // SoundCraft hub.12's own wording.
        'bad parameters for `instrument.load_preset`: `wavetable_synth` has no preset `big_room_lead`. Its presets: init, pluck. instrument.presets {instrument: "wavetable_synth"} lists them all.',
        "bad parameters for `track.inspect`: no track with id 999. Current tracks: 3 (Kick), 6 (Snare). session.inspect lists every track with its id, name and kind.",
      ]) {
        const { broker, calls } = soundcraft(() => refusal(message), {
          "engine.commands": catalog,
        });
        const error = yield* refused(broker, { command: "x" });
        expect(error.message).toBe(
          `The app refused: ${message}${/[.?]$/.test(message) ? "" : "."}`,
        );
        expect(calls).toHaveLength(1);
      }
    }),
  );

  it.effect("falls back to the command search when the catalog can't be read", () =>
    Effect.gen(function* () {
      const { broker } = soundcraft(() => refusal("unknown command `tempo.set`"));
      const error = yield* refused(broker, { command: "tempo.set" });
      expect(error.message).toBe(
        "The app refused: unknown command `tempo.set`. Find the command's id with studio_list_commands.",
      );
    }),
  );

  it.effect("lists current ids for a missing object from one document read", () =>
    Effect.gen(function* () {
      const document = Effect.succeed({
        tracks: [
          { id: 7, name: "Bass", kind: "instrument" },
          { id: 21, name: "Lead", kind: "instrument" },
        ],
      });
      const { broker, calls } = soundcraft(() => refusal("track.inspect: no such track"), {
        "document.inspect": document,
      });
      const error = yield* refused(broker, { command: "track.inspect", params: { track: 11 } });
      expect(error.message).toBe(
        'The app refused: track.inspect: no such track. Current tracks include 7 (Bass), 21 (Lead). For all, call studio_inspect_app {"aspect":"document","resultPath":"tracks","ids":true}.',
      );
      expect(calls.map((call) => call.method)).toEqual(["engine.execute", "document.inspect"]);
    }),
  );

  it.effect("adds nothing for a missing object the document does not list", () =>
    Effect.gen(function* () {
      const { broker, calls } = soundcraft(() => refusal("instrument.load: no such preset"), {
        "document.inspect": Effect.succeed({ tracks: [{ id: 7, name: "Bass" }] }),
      });
      const error = yield* refused(broker, { command: "instrument.load" });
      expect(error.message).toBe("The app refused: instrument.load: no such preset.");
      expect(calls).toHaveLength(2);
    }),
  );

  it.effect("suggests for the id the refusal quotes, and nothing when the app lists it", () =>
    Effect.gen(function* () {
      const { broker } = soundcraft(() => refusal("unknown command `event.tempo`"), {
        "engine.commands": catalog,
      });
      const listed = yield* refused(broker, { command: "toolbar.addCommand" });
      expect(listed.message).toBe("The app refused: unknown command `event.tempo`.");
      const typo = soundcraft(() => refusal("unknown command `event.temp`"), {
        "engine.commands": catalog,
      });
      const quoted = yield* refused(typo.broker, { command: "toolbar.addCommand" });
      expect(quoted.message).toContain("Closest listed commands: event.tempo {bpm, at?}");
    }),
  );

  it.effect("points bad params with no guidance at the hint, without another read", () =>
    Effect.gen(function* () {
      const { broker, calls } = soundcraft(() => refusal("track.inspect: `track` required"));
      const error = yield* refused(broker, { command: "track.inspect" });
      expect(error.message).toBe(
        'The app refused: track.inspect: `track` required. Check track.inspect\'s params hint with studio_list_commands {"query":"track.inspect"}.',
      );
      expect(calls).toHaveLength(1);
    }),
  );

  it.effect("treats a window's or frame's timer as a timeout, never as bad params", () =>
    Effect.gen(function* () {
      const { broker, calls } = soundcraft(() =>
        refusal("The app did not answer engine.execute within 60 s."),
      );
      const error = yield* refused(broker, { command: "track.new" });
      expect(error.reason).toBe("timeout");
      expect(error.message).toContain("may still have run");
      expect(error.message).not.toContain("params");
      expect(calls).toHaveLength(1);
      expect(error.message).toBe(
        "Studio did not answer in time. The command may still have run: call studio_inspect_app before you retry.",
      );
    }),
  );

  it.effect("keeps why a window's timer fired, such as a hidden window", () =>
    Effect.gen(function* () {
      const why =
        "This Hub window is hidden (minimized, or in a background browser tab), and SoundCraft answers only while the window can draw. Ask the user to bring The Hub to the front; anything already sent runs then.";
      const { broker } = soundcraft(() =>
        refusal(`The app did not answer engine.execute within 60 s. ${why}`),
      );
      const error = yield* refused(broker, { command: "track.new" });
      expect(error.reason).toBe("timeout");
      expect(error.message).toBe(
        `Studio did not answer in time. ${why} The command may still have run: call studio_inspect_app before you retry.`,
      );
    }),
  );

  it.effect("passes the window's own open refusals through, and warns before a repeat import", () =>
    Effect.gen(function* () {
      const dirty =
        "That Studio tab has unsaved changes. Ask the user to save or discard them, then call studio_open_app again.";
      const opening = soundcraft(() => Effect.die("unused"));
      const openRefused = yield* openApp(
        { ...opening.broker, invoke: () => refusal(dirty) },
        "t",
        { appId: "vectorcraft", path: "logo.svg" },
        () => Effect.succeed([]),
      ).pipe(Effect.flip);
      expect(openRefused.message).toBe(dirty);

      const tab: StudioTabStatus = {
        tabId: "studio:1",
        ownerThreadId: "t",
        sharedWith: [],
        appId: "soundcraft",
        documentPath: null,
        dirty: false,
        files: true,
        api: true,
      };
      const late = yield* openApp(
        {
          ...opening.broker,
          invoke: () =>
            Effect.fail(new StudioAutomationError({ reason: "timeout", message: "Late." })),
        },
        "t",
        { path: "kick.wav", import: true },
        () => Effect.succeed([]),
      ).pipe(Effect.flip);
      expect(late.message).toContain(
        "check the document with studio_inspect_app before you import",
      );
      const sent = yield* openApp(
        { ...opening.broker, invoke: () => Effect.succeed(tab) },
        "t",
        { path: "kick.wav", import: true },
        () => Effect.succeed([]),
      );
      expect(sent.next).toContain("Don't import it again");
    }),
  );

  it.effect("carries the advice into a batch's failed step", () =>
    Effect.gen(function* () {
      const { broker } = soundcraft(
        (input) =>
          (input.params as { readonly command: string }).command === "tempo.set"
            ? refusal("unknown command `tempo.set`")
            : Effect.succeed({ tracks: [21] }),
        { "engine.commands": catalog },
      );
      const ran = yield* runCommand(broker, "t", {
        commands: [{ command: "track.new" }, { command: "tempo.set", params: { bpm: 120 } }],
      });
      expect(ran).toMatchObject({ completed: 1, failedIndex: 1 });
      expect(ran.error).toContain("Closest listed commands: event.tempo {bpm, at?}");
      expect(ran.next).toContain("count from 0 again");
    }),
  );
});
