// oxlint-disable effecttsgo/node-builtin-import -- Exercise real attachment files and symlinks in a disposable directory.
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeServices from "@effect/platform-node/NodeServices";
import type { ChatAttachment } from "@t3tools/contracts/chatAttachment";
import { ThreadId } from "@t3tools/contracts/baseSchemas";
import * as Effect from "effect/Effect";
import { afterEach, beforeEach, vi } from "vite-plus/test";
import { expect, it } from "@effect/vitest";
import * as HostProcess from "@t3tools/shared/HostProcess";

import {
  createAttachmentId,
  createPendingAttachmentId,
  resolveAttachmentPath,
} from "../attachmentStore.ts";
import { loadMuseAttachments } from "./MuseAttachments.ts";
import { makeSender } from "./MuseBrowser.ts";

const threadId = ThreadId.make("thread:muse-test");
const file = {
  type: "file",
  name: "sample.txt",
  id: createAttachmentId(threadId, "txt")!,
  mimeType: "text/plain",
  sizeBytes: 5,
} satisfies ChatAttachment;
let directory: string;
const pathFor = (attachment: ChatAttachment) =>
  resolveAttachmentPath({ attachmentsDir: directory, attachment })!;
const load = (...files: ChatAttachment[]) => loadMuseAttachments(directory, threadId, files);

beforeEach(async () => {
  directory = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "t4-muse-files-"));
  await NodeFSP.writeFile(pathFor(file), "hello");
});
afterEach(async () => {
  await NodeFSP.rm(directory, { recursive: true, force: true });
});

it("loads only the selected bytes and upload metadata in order", async () => {
  const png = {
    type: "image",
    name: "image.png",
    id: createAttachmentId(threadId)!,
    mimeType: "image/png",
    sizeBytes: 8,
  };
  const pdf = {
    ...file,
    id: createAttachmentId(threadId, "pdf")!,
    name: "brief.pdf",
    mimeType: "application/pdf",
  };
  const header = Buffer.from("89504e470d0a1a0a", "hex");
  await NodeFSP.writeFile(pathFor(png), header);
  await NodeFSP.writeFile(pathFor(pdf), "%PDF-");
  expect(await load(png, file, pdf)).toEqual([
    { name: png.name, mimeType: png.mimeType, buffer: header },
    { name: file.name, mimeType: file.mimeType, buffer: Buffer.from("hello") },
    { name: pdf.name, mimeType: pdf.mimeType, buffer: Buffer.from("%PDF-") },
  ]);
  await NodeFSP.writeFile(pathFor(png), "notapng!");
  await expect(load(png)).rejects.toThrow("matching types");
});

it("refuses path aliases, unclaimed and unrelated files, and invalid batches", async () => {
  for (const id of [
    "sub/../" + file.id,
    createPendingAttachmentId("txt"),
    createAttachmentId("other", "txt")!,
  ]) {
    await expect(load({ ...file, id })).rejects.toThrow("this T4 thread");
  }
  await expect(load({ ...file, name: "../sample.txt" })).rejects.toThrow("this T4 thread");
  await expect(load(file, file)).rejects.toThrow("this T4 thread");
  await expect(load({ ...file, mimeType: "application/zip" })).rejects.toThrow("matching types");
  await expect(load({ ...file, sizeBytes: 6 })).rejects.toThrow("missing or changed");
  for (const [count, sizeBytes] of [
    [11, 5],
    [1, 10 * 1024 * 1024 + 1],
    [3, 7 * 1024 * 1024],
    [1, 0],
  ] as const) {
    await expect(
      load(...Array.from({ length: count }, () => ({ ...file, sizeBytes }))),
    ).rejects.toThrow("20 MiB");
  }
  await NodeFSP.writeFile(pathFor(file), Buffer.alloc(5));
  await expect(load(file)).rejects.toThrow("matching types");
});

it.skipIf(HostProcess.Platform.defaultValue() === "win32")(
  "rejects symlinks and hard links even with the right size",
  async () => {
    const target = NodePath.join(directory, "other.txt");
    await NodeFSP.rename(pathFor(file), target);
    await NodeFSP.symlink(target, pathFor(file));
    await expect(load(file)).rejects.toThrow("missing or changed");
    await NodeFSP.unlink(pathFor(file));
    await NodeFSP.link(target, pathFor(file));
    await expect(load(file)).rejects.toThrow("missing or changed");
  },
);

const launch = vi.hoisted(() => vi.fn());
const mockPlaywright = {
  chromium: { executablePath: () => "mock", launchPersistentContext: launch },
} as unknown as typeof import("playwright-core");

const runSend = Effect.fn("MuseAttachments.test.runSend")(function* (options: {
  permissions: boolean[];
  textOnly?: boolean;
  child?: boolean;
  uploadFails?: boolean;
  clickFails?: boolean;
  existing?: string;
}) {
  const steps: string[] = [];
  let url = "";
  let draft = options.existing ?? "";
  let uploads = 0;
  const ready = async () => {};
  const controls = {
    count: async () => uploads,
    nth: () => ({
      waitFor: ready,
      click: async () => {
        steps.push("remove");
        uploads--;
      },
    }),
  };
  const picker = {
    waitFor: ready,
    evaluateAll: async () => false,
    setInputFiles: async (files: unknown[]) => {
      expect(files).toEqual([
        { name: file.name, mimeType: file.mimeType, buffer: Buffer.from("hello") },
      ]);
      steps.push("upload");
      uploads = files.length;
    },
  };
  const composer = {
    locator: (selector: string) => {
      if (selector.includes("input[type=")) return picker;
      if (selector.includes("Remove")) return controls;
      if (selector.includes("progressbar"))
        return {
          first: () => ({
            waitFor: async () => {
              if (options.uploadFails) throw new Error("Still uploading");
              steps.push("ready");
            },
          }),
          count: async () => 0,
        };
      return { count: async () => 0 };
    },
  };
  const input = {
    waitFor: ready,
    locator: () => composer,
    inputValue: async () => draft,
    fill: async (text: string) => {
      draft = text;
      steps.push(text ? "fill" : "clear");
    },
  };
  const chat = {
    getByText: () => ({ first: () => ({ waitFor: ready }) }),
    innerText: async () => "",
  };
  const page = {
    close: ready,
    setDefaultTimeout: ready,
    waitForURL: ready,
    goto: async (target: string) => {
      url = target;
    },
    url: () => url,
    locator: (selector: string) =>
      selector.includes("Chat messages")
        ? chat
        : selector.includes("textarea")
          ? input
          : { count: async () => 0 },
    getByRole: () => ({
      click: async ({ trial }: { trial?: boolean }) => {
        if (trial) return;
        steps.push("send");
        if (options.clickFails) throw new Error("Delivery uncertain");
        url = "https://muse.ai/thread/12345678-1234-1234-1234-123456789abc";
      },
    }),
  };
  launch.mockResolvedValueOnce({ newPage: async () => page, on: ready, close: ready });
  const authorize = async () => {
    steps.push("authorize");
    return options.permissions.shift() ?? false;
  };
  const result = yield* Effect.gen(function* () {
    const send = yield* makeSender({
      directory,
      attachmentsDir: directory,
      connector: "Test",
      setupChat: "https://muse.ai/thread/setup",
      loadPlaywright: () => mockPlaywright,
    });
    yield* send(
      options.child ? ThreadId.make("child") : threadId,
      "ticket",
      "Hello",
      options.textOnly ? [] : [file],
      authorize,
      threadId,
    );
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer), Effect.result);
  return { steps, result: result._tag };
});

it.effect("loads a delegated file from its originating thread while sending to the child", () =>
  Effect.gen(function* () {
    expect(yield* runSend({ child: true, permissions: [true, true] })).toEqual({
      steps: ["authorize", "upload", "ready", "fill", "authorize", "send"],
      result: "Success",
    });
  }),
);

it.effect("checks access before placing bytes and again after upload readiness before Send", () =>
  Effect.gen(function* () {
    expect(yield* runSend({ permissions: [true, true] })).toEqual({
      steps: ["authorize", "upload", "ready", "fill", "authorize", "send"],
      result: "Success",
    });
  }),
);

it.effect("leaves existing drafts intact and cleans up on rejection or upload failure", () =>
  Effect.gen(function* () {
    expect(yield* runSend({ permissions: [true, true], existing: "leave this alone" })).toEqual({
      steps: [],
      result: "Failure",
    });
    expect(yield* runSend({ permissions: [false] })).toEqual({
      steps: ["authorize"],
      result: "Failure",
    });
    expect(yield* runSend({ permissions: [true], uploadFails: true })).toEqual({
      steps: ["authorize", "upload", "remove"],
      result: "Failure",
    });
    expect(yield* runSend({ permissions: [true, false] })).toEqual({
      steps: ["authorize", "upload", "ready", "fill", "authorize", "clear", "remove"],
      result: "Failure",
    });
    expect(yield* runSend({ permissions: [true, false], textOnly: true })).toEqual({
      steps: ["authorize", "fill", "authorize", "clear"],
      result: "Failure",
    });
  }),
);

it.effect("does not retry a click of uncertain outcome", () =>
  Effect.gen(function* () {
    expect(yield* runSend({ permissions: [true, true], textOnly: true, clickFails: true })).toEqual(
      {
        steps: ["authorize", "fill", "authorize", "send"],
        result: "Failure",
      },
    );
  }),
);
