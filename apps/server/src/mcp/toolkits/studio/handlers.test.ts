import type { ChatAttachment } from "@t3tools/contracts/chatAttachment";
import type { StudioHostStatus, StudioTabStatus } from "@t3tools/contracts/studio";
import { describe, expect, it } from "@effect/vitest";
import { MAX_TOOL_OUTPUT_IMAGE_BASE64_LENGTH } from "@t3tools/shared/toolOutput";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";

import {
  StudioAutomationError,
  type StudioAutomationBroker,
  type StudioAutomationInvokeInput,
} from "../../../studio/StudioAutomationBroker.ts";
import { MAX_AUDIO_BYTES } from "./commandMedia.ts";
import {
  MAX_RESULT_CHARS,
  getStatus,
  inspectApp,
  listCommands,
  openApp as openAppWith,
  runCommand,
} from "./handlers.ts";
import type { StudioToolError } from "./tools.ts";

const tab: StudioTabStatus = {
  tabId: "studio:1",
  ownerThreadId: "thread-1",
  sharedWith: [],
  appId: "vectorcraft",
  documentPath: "assets/logo.svg",
  dirty: false,
  files: true,
  api: true,
};

const host: StudioHostStatus = { focused: true, tabs: [tab] };

/** `openApp` with the caller's thread holding `stored` attachments; records each lookup. */
const lookups: Array<string> = [];
const openApp = (
  broker: Parameters<typeof openAppWith>[0],
  threadId: string | null,
  input: Parameters<typeof openAppWith>[2],
  stored: ReadonlyArray<ChatAttachment> = [],
) =>
  openAppWith(broker, threadId, input, (thread) => {
    lookups.push(thread);
    return Effect.succeed(stored);
  });

const fileAttachment = (id: string, name: string, mimeType = "audio/wav"): ChatAttachment =>
  ({ type: "file", id, name, mimeType, sizeBytes: 44 }) as ChatAttachment;

const fakeBroker = (
  answer: (input: StudioAutomationInvokeInput) => Effect.Effect<unknown, StudioAutomationError>,
  hosts: ReadonlyArray<StudioHostStatus> = [host],
) => {
  const calls: Array<StudioAutomationInvokeInput> = [];
  const broker: StudioAutomationBroker["Service"] = {
    connect: () => Stream.empty,
    report: () => Effect.void,
    respond: () => Effect.void,
    invoke: (input) => {
      calls.push(input);
      return answer(input);
    },
    hosts: Effect.succeed(hosts),
  };
  return { broker, calls };
};

const failing = (reason: StudioAutomationError["reason"]) =>
  fakeBroker(() => Effect.fail(new StudioAutomationError({ reason, message: "Window said no." })))
    .broker;

const pngOf = (width: number, height: number) => {
  const png = Buffer.alloc(24);
  png.writeUInt32BE(0x89504e47, 0);
  png.writeUInt32BE(0x0d0a1a0a, 4);
  png.writeUInt32BE(0x49484452, 12);
  png.writeUInt32BE(width, 16);
  png.writeUInt32BE(height, 20);
  return png.toString("base64");
};

/** A mono 16-bit WAV of `seconds` at 8 kHz. */
const wavOf = (seconds: number) => {
  const dataBytes = seconds * 16_000;
  const wav = Buffer.alloc(44 + dataBytes);
  wav.write("RIFF", 0, "ascii");
  wav.writeUInt32LE(36 + dataBytes, 4);
  wav.write("WAVE", 8, "ascii");
  wav.write("fmt ", 12, "ascii");
  wav.writeUInt32LE(16, 16);
  wav.writeUInt16LE(1, 20);
  wav.writeUInt16LE(1, 22);
  wav.writeUInt32LE(8_000, 24);
  wav.writeUInt32LE(16_000, 28);
  wav.writeUInt16LE(2, 32);
  wav.writeUInt16LE(16, 34);
  wav.write("data", 36, "ascii");
  wav.writeUInt32LE(dataBytes, 40);
  return wav.toString("base64");
};

describe("studio tool handlers", () => {
  it.effect("map each broker failure to a sentence with the next step", () =>
    Effect.gen(function* () {
      const messageOf = <A>(effect: Effect.Effect<A, StudioToolError>) =>
        effect.pipe(
          Effect.flip,
          Effect.map((error) => error.message),
        );
      expect(yield* messageOf(listCommands(failing("no-host"), "t", { query: "x" }))).toContain(
        "Ask the user to open The Hub",
      );
      expect(yield* messageOf(listCommands(failing("not-open"), "t", { query: "x" }))).toContain(
        "Call studio_open_app first",
      );
      expect(yield* messageOf(inspectApp(failing("unsupported"), "t", { aspect: "ui" }))).toContain(
        "Call studio_get_status",
      );
      expect(
        yield* messageOf(runCommand(failing("timeout"), "t", { command: "shape.rectangle" })),
      ).toContain("may still have run");
      expect(yield* messageOf(inspectApp(failing("timeout"), "t", { aspect: "ui" }))).toBe(
        "Studio did not answer in time. Call studio_get_status, then retry.",
      );
      expect(yield* messageOf(runCommand(failing("busy"), "t", { command: "x" }))).toBe(
        "Studio has too many requests waiting in that window; nothing was sent. Wait a moment and retry.",
      );
      expect(
        yield* messageOf(runCommand(failing("disconnected"), "t", { command: "x" })),
      ).toContain("may have run");
      expect(yield* messageOf(runCommand(failing("app-error"), "t", { command: "x" }))).toBe(
        "The app refused: Window said no.",
      );
    }),
  );

  it.effect("opens the app that takes the path and returns the window status", () =>
    Effect.gen(function* () {
      const { broker, calls } = fakeBroker(() => Effect.succeed(tab));
      const opened = yield* openApp(broker, "thread-1", { path: "assets/logo.svg" });
      expect(calls[0]).toMatchObject({
        threadId: "thread-1",
        operation: "open",
        appId: "vectorcraft",
        path: "assets/logo.svg",
      });
      expect(opened.tab).toEqual(tab);
      const refused = yield* openApp(broker, "thread-1", { path: "notes.txt" }).pipe(Effect.flip);
      expect(refused.message).toContain("Pass appId");
    }),
  );

  it.effect("answers the steps agents kept guessing at", () =>
    Effect.gen(function* () {
      // Opening says how to find the app's new-document command.
      const opened = yield* openApp(fakeBroker(() => Effect.succeed(tab)).broker, "t", {
        appId: "vectorcraft",
      });
      expect(opened.next).toContain("'new'");

      // No query lists commands from the start.
      const all = yield* listCommands(
        fakeBroker(() => Effect.succeed([{ id: "a.one" }, { id: "b.two" }])).broker,
        "t",
        {},
      );
      expect(all.commands.map((command) => command.id)).toEqual(["a.one", "b.two"]);

      // An app without a document inspector points at its own inspect commands.
      const missing = yield* inspectApp(
        fakeBroker(() =>
          Effect.fail(
            new StudioAutomationError({
              reason: "app-error",
              message: "unknown method `document.inspect`",
            }),
          ),
        ).broker,
        "t",
        { aspect: "document" },
      ).pipe(Effect.flip);
      expect(missing.reason).toBe("unsupported");
      expect(missing.message).toContain("studio_list_commands");
      expect(missing.message).toContain("inspect");
    }),
  );

  it.effect("imports a file into the caller's open tab without replacing its document", () =>
    Effect.gen(function* () {
      const session = { ...tab, appId: "soundcraft" as const, documentPath: "song.scraft" };
      const { broker, calls } = fakeBroker(() => Effect.succeed(session));
      const imported = yield* openApp(broker, "thread-1", {
        path: "samples/kick.wav",
        import: true,
      });
      expect(calls[0]).toMatchObject({
        operation: "open",
        appId: "soundcraft",
        path: "samples/kick.wav",
        import: true,
        expectAppId: "soundcraft",
      });
      expect(imported).toMatchObject({ tab: session, imported: "samples/kick.wav" });
      expect(imported.next).toContain("assets.list");
      // The key reaches the window, which adds the file once however often the call is retried.
      yield* openApp(broker, "thread-1", {
        path: "samples/kick.wav",
        import: true,
        idempotencyKey: "kick-1",
      });
      expect(calls[1]).toMatchObject({ import: true, importKey: "kick-1" });
      expect(imported.next).toContain("track");

      // A file the app opens but can't import, or an import with no path, never asks a window.
      const replaces = yield* openApp(broker, "thread-1", {
        path: "other.scraft",
        import: true,
      }).pipe(Effect.flip);
      expect(replaces.reason).toBe("invalid-input");
      expect(replaces.message).toBe(
        "SoundCraft can't import .scraft files into an open document. Leave import off to open it in place of the document.",
      );
      const art = yield* openApp(broker, "thread-1", { path: "logo.svg", import: true }).pipe(
        Effect.flip,
      );
      expect(art.message).toContain("VectorCraft can't import .svg");
      const still = yield* openApp(broker, "thread-1", { path: "logo.png", import: true }).pipe(
        Effect.flip,
      );
      expect(still.message).toBe(
        "PhotoCraft can't import .png files into an open document. FilmCraft can: pass appId filmcraft. Leave import off to open it in place of the document.",
      );
      const bare = yield* openApp(broker, "thread-1", { appId: "soundcraft", import: true }).pipe(
        Effect.flip,
      );
      expect(bare.message).toBe("import takes the path of the file to add.");
      expect(calls).toHaveLength(2);
    }),
  );

  describe("importing a chat attachment", () => {
    const session = { ...tab, appId: "soundcraft" as const, documentPath: "song.scraft" };
    const song = fileAttachment("thread-1-00000000-0000-4000-8000-000000000001-wav", "song.wav");

    it.effect("adds the calling thread's attachment to its open tab", () =>
      Effect.gen(function* () {
        lookups.length = 0;
        const { broker, calls } = fakeBroker(() => Effect.succeed(session));
        const imported = yield* openApp(
          broker,
          "thread-1",
          { attachment: "song.wav", import: true },
          [song],
        );
        expect(lookups).toEqual(["thread-1"]);
        expect(calls[0]).toEqual({
          threadId: "thread-1",
          operation: "open",
          appId: "soundcraft",
          import: true,
          attachment: { id: song.id, name: "song.wav" },
          expectAppId: "soundcraft",
          timeoutMs: 60_000,
        });
        expect(imported).toMatchObject({ tab: session, imported: "song.wav" });
        expect(imported.next).toContain("assets.list");

        // By id too, and the newest of two attachments with one name.
        const newer = fileAttachment(
          "thread-1-00000000-0000-4000-8000-000000000002-wav",
          "song.wav",
        );
        yield* openApp(broker, "thread-1", { attachment: song.id, import: true }, [song, newer]);
        expect(calls[1]?.attachment).toEqual({ id: song.id, name: "song.wav" });
        yield* openApp(broker, "thread-1", { attachment: "song.wav", import: true }, [song, newer]);
        expect(calls[2]?.attachment).toEqual({ id: newer.id, name: "song.wav" });
      }),
    );

    it.effect("refuses another thread's attachment before anything is read", () =>
      Effect.gen(function* () {
        lookups.length = 0;
        const { broker, calls } = fakeBroker(() => Effect.succeed(session));
        // Only the calling thread's messages are searched; another thread's id is not among them.
        const other = "thread-2-00000000-0000-4000-8000-000000000003-wav";
        const refused = yield* openApp(
          broker,
          "thread-1",
          { appId: "soundcraft", attachment: other, import: true },
          [song],
        ).pipe(Effect.flip);
        expect(refused.reason).toBe("invalid-input");
        expect(refused.message).toBe(
          `This thread has no chat attachment ${other}. Pass the name in its [Attached file "…"] line in this thread.`,
        );
        expect(lookups).toEqual(["thread-1"]);
        expect(calls).toEqual([]);

        // A thread-less caller has no chat attachments to import.
        const threadless = yield* openApp(broker, null, { attachment: "song.wav", import: true }, [
          song,
        ]).pipe(Effect.flip);
        expect(threadless.message).toBe("Only a thread's agent can import its chat attachments.");
        expect(calls).toEqual([]);
      }),
    );

    it.effect("refuses an attachment the app can't import, without asking a window", () =>
      Effect.gen(function* () {
        const { broker, calls } = fakeBroker(() => Effect.succeed(session));
        const notes = fileAttachment(
          "thread-1-00000000-0000-4000-8000-000000000004-txt",
          "notes.txt",
        );
        const refused = yield* openApp(
          broker,
          "thread-1",
          { appId: "soundcraft", attachment: "notes.txt", import: true },
          [notes],
        ).pipe(Effect.flip);
        expect(refused.message).toBe(
          "SoundCraft can't import .txt files into an open document. Leave import off to open it in place of the document.",
        );
        const unknown = yield* openApp(
          broker,
          "thread-1",
          { attachment: "notes.txt", import: true },
          [notes],
        ).pipe(Effect.flip);
        expect(unknown.message).toBe("No Studio app imports notes.txt. Pass appId to choose one.");
        expect(calls).toEqual([]);
      }),
    );

    it.effect("refuses path with attachment, an attachment without import, and saved paths", () =>
      Effect.gen(function* () {
        lookups.length = 0;
        const { broker, calls } = fakeBroker(() => Effect.succeed(session));
        const both = yield* openApp(
          broker,
          "thread-1",
          { path: "samples/kick.wav", attachment: "song.wav", import: true },
          [song],
        ).pipe(Effect.flip);
        expect(both.message).toBe("Pass path or attachment, not both.");
        const opening = yield* openApp(broker, "thread-1", { attachment: "song.wav" }, [song]).pipe(
          Effect.flip,
        );
        expect(opening.message).toBe(
          "attachment works only with import: true, adding it to the open document.",
        );
        const saved = yield* openApp(
          broker,
          "thread-1",
          { attachment: `/home/me/.t3/userdata/attachments/${song.id}.wav`, import: true },
          [song],
        ).pipe(Effect.flip);
        expect(saved.message).toBe(
          'attachment takes the name in the [Attached file "…"] line, such as song.wav, not its saved path.',
        );
        expect(lookups).toEqual([]);
        expect(calls).toEqual([]);
      }),
    );
  });

  it.effect("refuses a path outside the project before asking any window", () =>
    Effect.gen(function* () {
      const { broker, calls } = fakeBroker(() => Effect.succeed(host));
      for (const path of ["/Users/me/Pictures/a.png", "~/a.png", "C:\\a.png", "art/../../a.png"]) {
        const refused = yield* openApp(broker, "thread-1", { path }).pipe(Effect.flip);
        expect(refused.reason).toBe("invalid-input");
        expect(refused.message).toBe(
          "studio_open_app takes a path relative to the project, such as assets/logo.svg.",
        );
      }
      expect(calls).toEqual([]);
    }),
  );

  it.effect("searches the app's catalog once per call, refusing bad searches before asking", () =>
    Effect.gen(function* () {
      const { broker, calls } = fakeBroker(() =>
        Effect.succeed({ commands: [{ id: "event.tempo" }, { id: "track.new" }] }),
      );
      const found = yield* listCommands(broker, "t", { queries: ["tempo", "track"], limit: 5 });
      expect(found.commands.map((command) => command.id)).toEqual(["event.tempo", "track.new"]);
      expect(calls).toHaveLength(1);
      expect(calls[0]).toMatchObject({ operation: "request", method: "engine.commands" });
      for (const input of [
        { query: "tempo", queries: ["track"] },
        { queries: ["tempo", " TEMPO "] },
        { queries: [" "] },
      ]) {
        const refused = yield* listCommands(broker, "t", input).pipe(Effect.flip);
        expect(refused.reason).toBe("invalid-input");
      }
      expect(calls).toHaveLength(1);
    }),
  );

  it.effect("bounds long JSON results and marks them truncated", () =>
    Effect.gen(function* () {
      const huge = {
        layers: Array.from({ length: 5_000 }, (_, index) => ({ name: `layer ${index}` })),
      };
      const { broker, calls } = fakeBroker(() => Effect.succeed(huge));
      const inspected = yield* inspectApp(broker, "t", { aspect: "document" });
      expect(calls[0]).toMatchObject({ method: "document.inspect" });
      expect(inspected.truncated).toBe(true);
      const data = "data" in inspected ? inspected.data : undefined;
      expect(typeof data).toBe("string");
      expect(String(data).length).toBeLessThanOrEqual(MAX_RESULT_CHARS);
      const ran = yield* runCommand(broker, "t", { command: "document.export" });
      expect(calls[1]).toMatchObject({
        method: "engine.execute",
        params: { command: "document.export", params: {} },
      });
      expect(ran.truncated).toBe(true);
      const small = yield* runCommand(fakeBroker(() => Effect.succeed({ ok: true })).broker, "t", {
        command: "x",
      });
      expect(small).toEqual({ result: { ok: true }, truncated: false });
    }),
  );

  it.effect("pages a large document's ids by path, keeping the app's own ids and types", () =>
    Effect.gen(function* () {
      const nextOf = (result: object) => ("next" in result ? result.next : undefined);
      const tracks = Array.from({ length: 120 }, (_, index) => ({
        id: index % 2 === 0 ? 1_000 + index : `t-${index}`,
        name: `Track ${index}`,
        kind: "audio",
        clips: Array.from({ length: 40 }, (_, clip) => ({ id: clip, notes: "n".repeat(50) })),
      }));
      const { broker } = fakeBroker(() => Effect.succeed({ name: "Song", tracks, markers: [] }));
      const whole = yield* inspectApp(broker, "t", { aspect: "document" });
      expect(whole.truncated).toBe(true);
      expect(nextOf(whole)).toContain("tracks (120 items)");
      expect(nextOf(whole)).toContain('resultPath "tracks" with ids true');

      const page = yield* inspectApp(broker, "t", {
        aspect: "document",
        resultPath: "tracks",
        ids: true,
        offset: 1,
        limit: 2,
      });
      expect(page).toMatchObject({
        data: [
          { id: "t-1", name: "Track 1", kind: "audio" },
          { id: 1_002, name: "Track 2", kind: "audio" },
        ],
        total: 120,
        truncated: false,
      });
      expect(nextOf(page)).toContain("offset 3");

      // A list without ids is never given positions in their place.
      const noIds = yield* inspectApp(
        fakeBroker(() => Effect.succeed({ rows: [{ label: "a" }, { label: "b" }] })).broker,
        "t",
        { aspect: "ui", resultPath: "rows", ids: true },
      );
      expect(noIds).toMatchObject({ total: 2, truncated: false });
      expect("data" in noIds).toBe(false);
      expect(nextOf(noIds)).toContain("without an id");
      expect(nextOf(noIds)).toContain("label");

      const missing = yield* inspectApp(broker, "t", { aspect: "document", resultPath: "busses" });
      expect(nextOf(missing)).toContain("nothing at busses");
      expect(nextOf(missing)).toContain("tracks");

      const shot = yield* inspectApp(broker, "t", { aspect: "screenshot", ids: true }).pipe(
        Effect.flip,
      );
      expect(shot.reason).toBe("invalid-input");
    }),
  );

  it.effect("returns a screenshot from any of the app's base64 keys", () =>
    Effect.gen(function* () {
      const png = Buffer.alloc(24);
      png.writeUInt32BE(0x89504e47, 0);
      png.writeUInt32BE(0x0d0a1a0a, 4);
      png.writeUInt32BE(0x49484452, 12);
      png.writeUInt32BE(640, 16);
      png.writeUInt32BE(480, 20);
      const { broker, calls } = fakeBroker(() =>
        Effect.succeed({ pngBase64: png.toString("base64") }),
      );
      const shot = yield* inspectApp(broker, "t", { aspect: "screenshot" });
      expect(calls[0]).toMatchObject({ method: "ui.screenshot", params: { data: true } });
      expect(shot.screenshot).toMatchObject({ mimeType: "image/png", width: 640, height: 480 });
      const none = yield* inspectApp(fakeBroker(() => Effect.succeed({})).broker, "t", {
        aspect: "screenshot",
      }).pipe(Effect.flip);
      expect(none.reason).toBe("unsupported");
      const huge = png.toString("base64") + "A".repeat(MAX_TOOL_OUTPUT_IMAGE_BASE64_LENGTH);
      const tooLarge = yield* inspectApp(
        fakeBroker(() => Effect.succeed({ png: huge })).broker,
        "t",
        {
          aspect: "screenshot",
        },
      ).pipe(Effect.flip);
      expect(tooLarge.reason).toBe("too-large");
      expect(tooLarge.message).toContain("640x480");
      expect(tooLarge.message).toContain("aspect document");
    }),
  );

  it.effect("adds a screenshot to a command's result only when asked to look", () =>
    Effect.gen(function* () {
      const png = Buffer.alloc(24);
      png.writeUInt32BE(0x89504e47, 0);
      png.writeUInt32BE(0x49484452, 12);
      png.writeUInt32BE(320, 16);
      png.writeUInt32BE(200, 20);
      const { broker, calls } = fakeBroker((input) =>
        Effect.succeed(input.method === "ui.screenshot" ? { png: png.toString("base64") } : "ok"),
      );
      const plain = yield* runCommand(broker, "t", { command: "shape.ellipse" });
      expect(plain).toEqual({ result: "ok", truncated: false });
      expect(calls.map((call) => call.method)).toEqual(["engine.execute"]);

      const looked = yield* runCommand(broker, "t", { command: "shape.ellipse", look: true });
      expect(calls.map((call) => call.method)).toEqual([
        "engine.execute",
        "engine.execute",
        "ui.screenshot",
      ]);
      expect(looked).toMatchObject({
        screenshot: { mimeType: "image/png", width: 320, height: 200 },
      });

      // The command ran, so a failed screenshot is a note rather than the call's failure.
      const blind = yield* runCommand(
        fakeBroker((input) =>
          input.method === "ui.screenshot"
            ? Effect.fail(new StudioAutomationError({ reason: "timeout", message: "Slow." }))
            : Effect.succeed("ok"),
        ).broker,
        "t",
        { command: "shape.ellipse", look: true },
      );
      expect(blind.result).toBe("ok");
      expect(blind).not.toHaveProperty("screenshot");
      expect(blind.next).toMatch(/^No screenshot: /);
    }),
  );

  it.effect("passes saveTo to the window and reports what became of the file", () =>
    Effect.gen(function* () {
      const reply = {
        result: { dataBase64: "[6 bytes, saved to art/logo.svg]", bytes: 6 },
        saveTo: { status: "saved", path: "art/logo.svg", bytes: 6 },
      };
      const { broker, calls } = fakeBroker(() => Effect.succeed(reply));
      const saved = yield* runCommand(broker, "t", {
        command: "document.export",
        params: { format: "svg" },
        saveTo: "art/logo.svg",
      });
      expect(calls[0]).toMatchObject({
        method: "engine.execute",
        params: { command: "document.export", params: { format: "svg" } },
        saveTo: "art/logo.svg",
      });
      expect(saved).toEqual({ ...reply, truncated: false });

      const declined = yield* runCommand(
        fakeBroker(() =>
          Effect.succeed({ result: {}, saveTo: { status: "declined", path: "a.svg" } }),
        ).broker,
        "t",
        { command: "document.export", saveTo: "a.svg" },
      );
      expect(declined.next).toContain("declined");

      const noData = yield* runCommand(
        fakeBroker(() => Effect.succeed({ result: { ok: true }, saveTo: { status: "no-data" } }))
          .broker,
        "t",
        { command: "file.save", saveTo: "a.svg" },
      );
      expect(noData.saveTo).toEqual({ status: "no-data" });
      expect(noData.next).toContain("without saveTo");

      // A window without saveTo answers with the plain result: never claim a save.
      const old = yield* runCommand(fakeBroker(() => Effect.succeed({ ok: true })).broker, "t", {
        command: "document.export",
        saveTo: "a.svg",
      });
      expect(old.saveTo).toBeUndefined();
      expect(old.next).toContain("update The Hub");

      const outside = yield* runCommand(broker, "t", { command: "x", saveTo: "/etc/a.svg" }).pipe(
        Effect.flip,
      );
      expect(outside.reason).toBe("invalid-input");
      expect(calls).toHaveLength(1);

      // A batch's saveTo goes with its last item only.
      const batch = fakeBroker((input) =>
        Effect.succeed(input.saveTo === undefined ? "ok" : reply),
      );
      const batchSaved = yield* runCommand(batch.broker, "t", {
        commands: [{ command: "clip.add" }, { command: "document.export" }],
        saveTo: "art/logo.svg",
      });
      expect(batch.calls.map((call) => call.saveTo)).toEqual([undefined, "art/logo.svg"]);
      expect(batchSaved.saveTo).toEqual(reply.saveTo);
      expect(batchSaved.results).toEqual(["ok", reply.result]);
    }),
  );

  it.effect("takes command or commands, never both or neither, before anything is sent", () =>
    Effect.gen(function* () {
      const { broker, calls } = fakeBroker(() => Effect.succeed("ok"));
      const neither = yield* runCommand(broker, "t", {}).pipe(Effect.flip);
      expect(neither.reason).toBe("invalid-input");
      expect(neither.message).toContain("Nothing ran");
      const both = yield* runCommand(broker, "t", {
        command: "a",
        commands: [{ command: "b" }],
      }).pipe(Effect.flip);
      expect(both.message).toContain("not both");
      const empty = yield* runCommand(broker, "t", { commands: [] }).pipe(Effect.flip);
      expect(empty.reason).toBe("invalid-input");
      const tooMany = yield* runCommand(broker, "t", {
        commands: Array.from({ length: 201 }, () => ({ command: "a" })),
      }).pipe(Effect.flip);
      expect(tooMany.message).toContain("200");
      const pagedBatch = yield* runCommand(broker, "t", {
        commands: [{ command: "a" }],
        resultPath: "items",
      }).pipe(Effect.flip);
      expect(pagedBatch.message).toContain("resultPath");
      expect(calls).toEqual([]);
    }),
  );

  it.effect("runs a batch in order and stops at the first failure with counts", () =>
    Effect.gen(function* () {
      const { broker, calls } = fakeBroker((input) => {
        const { command } = input.params as { command: string };
        return command === "bad"
          ? Effect.fail(new StudioAutomationError({ reason: "app-error", message: "No clip." }))
          : Effect.succeed({ ran: command });
      });
      const ran = yield* runCommand(broker, "t", {
        commands: [{ command: "a" }, { command: "b" }, { command: "bad" }, { command: "d" }],
      });
      expect(calls.map((call) => (call.params as { command: string }).command)).toEqual([
        "a",
        "b",
        "bad",
      ]);
      expect(ran).toMatchObject({
        completed: 2,
        total: 4,
        results: [{ ran: "a" }, { ran: "b" }],
        failedIndex: 2,
        truncated: false,
      });
      expect(ran.error).toContain("The app refused: No clip.");
      expect(ran.next).toContain("1 did not run");

      // Nothing ran yet, so a first item's failure is the call's failure, as for one command.
      const first = yield* runCommand(broker, "t", {
        commands: [{ command: "bad" }, { command: "a" }],
      }).pipe(Effect.flip);
      expect(first.message).toContain("The app refused: No clip.");
      expect(first.message).toContain("(Item 0 of 2; no later item ran.)");

      // An item that timed out may have run, so the next step is to look, not to resend it.
      const slow = yield* runCommand(
        fakeBroker((input) =>
          (input.params as { command: string }).command === "slow"
            ? Effect.fail(new StudioAutomationError({ reason: "timeout", message: "Slow." }))
            : Effect.succeed("ok"),
        ).broker,
        "t",
        { commands: [{ command: "a" }, { command: "slow" }] },
      );
      expect(slow.error).toContain("may still have run");
      expect(slow.next).toContain("studio_inspect_app");
    }),
  );

  it.effect("fills $<index>.<path> params from earlier results", () =>
    Effect.gen(function* () {
      const results: Record<string, unknown> = {
        track: { id: "track-1" },
        clip: { clip: { id: "clip-1", notes: [{ id: "note-1" }] } },
      };
      const { broker, calls } = fakeBroker((input) =>
        Effect.succeed(results[(input.params as { command: string }).command] ?? "ok"),
      );
      const ran = yield* runCommand(broker, "t", {
        commands: [
          { command: "track" },
          { command: "clip", params: { trackId: "$0.id" } },
          {
            command: "note",
            params: { clipId: "$1.clip.id", where: { ids: ["$1.clip.notes.0.id", 3] }, price: "$" },
          },
          { command: "note", params: { clipId: "$1.clip.nope" } },
        ],
      });
      expect(calls[1]?.params).toEqual({ command: "clip", params: { trackId: "track-1" } });
      expect(calls[2]?.params).toEqual({
        command: "note",
        params: { clipId: "clip-1", where: { ids: ["note-1", 3] }, price: "$" },
      });
      expect(ran.completed).toBe(3);
      expect(ran.failedIndex).toBe(3);
      expect(ran.error).toContain('"$1.clip.nope"');
      expect(calls).toHaveLength(3);

      const forward = yield* runCommand(broker, "t", {
        commands: [{ command: "track" }, { command: "clip", params: { id: "$1.id" } }],
      });
      expect(forward.failedIndex).toBe(1);
      expect(forward.error).toContain("earlier");
    }),
  );

  it.effect("takes one screenshot at the end of a batch, even after a failure", () =>
    Effect.gen(function* () {
      const png = Buffer.alloc(24);
      png.writeUInt32BE(0x89504e47, 0);
      png.writeUInt32BE(0x49484452, 12);
      png.writeUInt32BE(320, 16);
      png.writeUInt32BE(200, 20);
      const { broker, calls } = fakeBroker((input) =>
        input.method === "ui.screenshot"
          ? Effect.succeed({ png: png.toString("base64") })
          : (input.params as { command: string }).command === "bad"
            ? Effect.fail(new StudioAutomationError({ reason: "app-error", message: "No." }))
            : Effect.succeed("ok"),
      );
      const looked = yield* runCommand(broker, "t", {
        commands: [{ command: "a" }, { command: "b" }, { command: "c" }],
        look: true,
      });
      expect(calls.map((call) => call.method)).toEqual([
        "engine.execute",
        "engine.execute",
        "engine.execute",
        "ui.screenshot",
      ]);
      expect(looked.screenshot).toMatchObject({ width: 320, height: 200 });

      const partial = yield* runCommand(broker, "t", {
        commands: [{ command: "a" }, { command: "bad" }, { command: "c" }],
        look: true,
      });
      expect(partial.failedIndex).toBe(1);
      expect(partial.screenshot).toMatchObject({ width: 320 });
      expect(calls.slice(4).map((call) => call.method)).toEqual([
        "engine.execute",
        "engine.execute",
        "ui.screenshot",
      ]);
    }),
  );

  it.effect("keeps a batch's counts when its results are cut to the budget", () =>
    Effect.gen(function* () {
      const fat = { blob: "x".repeat(2_000) };
      const { broker } = fakeBroker(() => Effect.succeed(fat));
      const ran = yield* runCommand(broker, "t", {
        commands: Array.from({ length: 200 }, () => ({ command: "a" })),
      });
      expect(ran.completed).toBe(200);
      expect(ran.total).toBe(200);
      expect(ran.truncated).toBe(true);
      expect(ran.results).toHaveLength(200);
      expect(JSON.stringify(ran.results).length).toBeLessThanOrEqual(MAX_RESULT_CHARS);
    }),
  );

  it.effect("stops a batch at its deadline and says the rest did not run", () =>
    Effect.gen(function* () {
      const { broker, calls } = fakeBroker(() => Effect.sleep("100 seconds").pipe(Effect.as("ok")));
      const fiber = yield* runCommand(broker, "t", {
        commands: Array.from({ length: 5 }, () => ({ command: "a" })),
      }).pipe(Effect.forkChild);
      yield* TestClock.adjust("10 minutes");
      const ran = yield* Fiber.join(fiber);
      expect(ran.completed).toBe(3);
      expect(ran.total).toBe(5);
      expect(ran.failedIndex).toBe(3);
      expect(ran.error).toContain("did not run");
      expect(calls).toHaveLength(3);
      expect(calls.every((call) => (call.timeoutMs ?? 0) <= 60_000)).toBe(true);
    }),
  );

  it.effect("refuses when the expected app is not the one open", () =>
    Effect.gen(function* () {
      const { broker, calls } = fakeBroker(() =>
        Effect.fail(
          new StudioAutomationError({
            reason: "wrong-app",
            message: "VectorCraft is open, not SoundCraft. Call studio_open_app first.",
          }),
        ),
      );
      const run = yield* runCommand(broker, "t", { command: "a", appId: "soundcraft" }).pipe(
        Effect.flip,
      );
      expect(run.reason).toBe("wrong-app");
      expect(run.message).toBe("VectorCraft is open, not SoundCraft. Call studio_open_app first.");
      const list = yield* listCommands(broker, "t", { appId: "soundcraft" }).pipe(Effect.flip);
      expect(list.message).toContain("Call studio_open_app first");
      expect(calls.map((call) => call.expectAppId)).toEqual(["soundcraft", "soundcraft"]);
    }),
  );

  it.effect("reads part of a command's result with resultPath, paging arrays", () =>
    Effect.gen(function* () {
      const plugins = Array.from({ length: 150 }, (_, index) => ({ id: `plugin-${index}` }));
      const { broker } = fakeBroker(() =>
        Effect.succeed({ meta: { version: "2" }, plugins, effects: [] }),
      );
      const page = yield* runCommand(broker, "t", {
        command: "engine.plugins",
        resultPath: "plugins",
        offset: 100,
        limit: 30,
      });
      expect(page.result).toEqual(plugins.slice(100, 130));
      expect(page.total).toBe(150);
      expect(page.next).toContain("offset 130");
      // The command may have been an edit, so paging is offered only for a read.
      expect(page.next).toContain("If the command only reads");

      const version = yield* runCommand(broker, "t", {
        command: "engine.plugins",
        resultPath: "meta.version",
      });
      expect(version).toEqual({ result: "2", truncated: false });

      const missing = yield* runCommand(broker, "t", {
        command: "engine.plugins",
        resultPath: "instruments",
      });
      expect(missing.result).toBeUndefined();
      expect(missing.next).toContain("meta, plugins, effects");

      // A whole result past the budget names its keys, so the next call can pick one.
      const huge = { plugins: Array.from({ length: 5_000 }, (_, index) => ({ id: index })) };
      const cut = yield* runCommand(fakeBroker(() => Effect.succeed(huge)).broker, "t", {
        command: "engine.plugins",
      });
      expect(cut.truncated).toBe(true);
      expect(cut.next).toContain("resultPath");
      expect(cut.next).toContain("plugins");

      // A result that is itself a long list pages without resultPath.
      const list = fakeBroker(() => Effect.succeed(huge.plugins)).broker;
      const listCut = yield* runCommand(list, "t", { command: "engine.plugins" });
      expect(listCut.next).toContain("list of 5000");
      expect(listCut.next).toContain("studio_inspect_app instead");
      const listPage = yield* runCommand(list, "t", { command: "engine.plugins", limit: 10 });
      expect(listPage.result).toEqual(huge.plugins.slice(0, 10));
      expect(listPage.total).toBe(5_000);
    }),
  );

  it.effect("returns an audio.view image, keyed plain pngBase64, as media", () =>
    Effect.gen(function* () {
      const view = { kind: "pianoroll", pngBase64: pngOf(1200, 685), axes: { secPerPixel: 0.01 } };
      const { broker } = fakeBroker(() => Effect.succeed(view));
      const ran = yield* runCommand(broker, "t", { command: "audio.view" });
      expect(ran.result).toMatchObject({ pngBase64: "[image, 1200x685, in this result]" });
      expect(ran.media?.map((block) => block.type)).toEqual(["image"]);
    }),
  );

  it.effect("returns images and audio in a command's result as media, with markers", () =>
    Effect.gen(function* () {
      const preview = {
        dataBase64: wavOf(4),
        spectrogramPngBase64: pngOf(512, 160),
        measurements: { peakDb: -1.2 },
      };
      const { broker } = fakeBroker(() => Effect.succeed(preview));
      // Audio comes only when asked for, since a client may turn it into text.
      const quiet = yield* runCommand(broker, "t", { command: "audio.render_preview" });
      expect(quiet.result).toMatchObject({
        dataBase64: "[audio/wav, 4.0 s, 63 KB, not attached: pass audio true]",
        spectrogramPngBase64: "[image, 512x160, in this result]",
      });
      expect(quiet.media?.map((block) => block.type)).toEqual(["image"]);

      const ran = yield* runCommand(broker, "t", { command: "audio.render_preview", audio: true });
      expect(ran.result).toEqual({
        dataBase64: "[audio/wav, 4.0 s, 63 KB, in this result]",
        spectrogramPngBase64: "[image, 512x160, in this result]",
        measurements: { peakDb: -1.2 },
      });
      expect(ran.media).toEqual([
        {
          type: "audio",
          mimeType: "audio/wav",
          data: preview.dataBase64,
          seconds: 4,
          bytes: 64_044,
        },
        {
          type: "image",
          mimeType: "image/png",
          data: preview.spectrogramPngBase64,
          width: 512,
          height: 160,
        },
      ]);

      // A batch attaches its last item's media only.
      const batch = yield* runCommand(broker, "t", {
        commands: [{ command: "audio.render_preview" }, { command: "audio.render_preview" }],
        audio: true,
      });
      expect(batch.media).toHaveLength(2);
      expect(batch.results?.[1]).toMatchObject({
        dataBase64: "[audio/wav, 4.0 s, 63 KB, in this result]",
      });

      // Past the size caps, the marker stays and the block is left out.
      const huge = {
        dataBase64: wavOf(4) + "A".repeat(Math.ceil((MAX_AUDIO_BYTES * 4) / 3)),
        spectrogramPngBase64: pngOf(512, 160) + "A".repeat(MAX_TOOL_OUTPUT_IMAGE_BASE64_LENGTH),
      };
      const big = yield* runCommand(fakeBroker(() => Effect.succeed(huge)).broker, "t", {
        command: "audio.render_preview",
        audio: true,
      });
      expect(big.media).toBeUndefined();
      expect(big.result).toMatchObject({
        dataBase64: expect.stringContaining("too large to return"),
        spectrogramPngBase64: "[image, 512x160, too large to return]",
      });
      expect(big.next).toContain("not attached");

      // saveTo writes the file, so it is not attached as well.
      const saved = yield* runCommand(
        fakeBroker(() =>
          Effect.succeed({
            result: preview,
            saveTo: { status: "saved", path: "mix.wav", bytes: 64_044 },
          }),
        ).broker,
        "t",
        { command: "audio.render_preview", saveTo: "mix.wav", audio: true },
      );
      expect(saved.media?.map((block) => block.type)).toEqual(["image"]);
    }),
  );

  it.effect("reads the calling thread's own and shared tabs from the hosts' last reports", () =>
    Effect.gen(function* () {
      const shared = {
        ...tab,
        tabId: "studio:2",
        ownerThreadId: "thread-2",
        sharedWith: ["thread-1"],
      };
      const others = { ...tab, tabId: "studio:3", ownerThreadId: "thread-3" };
      const reports: ReadonlyArray<StudioHostStatus> = [
        { focused: true, tabs: [tab, others] },
        { focused: false, tabs: [shared] },
      ];
      const broker = fakeBroker(() => Effect.die("unused"), reports).broker;
      const status = yield* getStatus(broker, "thread-1", {});
      expect(status).toEqual({ tabs: [tab, shared], truncated: false });
      const third = yield* getStatus(broker, "thread-3", {});
      expect(third.tabs).toEqual([others]);
      const stranger = yield* getStatus(broker, "thread-4", {});
      expect(stranger).toMatchObject({
        tabs: [],
        next: "This thread has no Studio tab. Call studio_open_app.",
      });
      const empty = yield* getStatus(
        fakeBroker(() => Effect.die("unused"), []).broker,
        "thread-1",
        {},
      );
      expect(empty.next).toContain("Ask the user to open The Hub");
    }),
  );
});
