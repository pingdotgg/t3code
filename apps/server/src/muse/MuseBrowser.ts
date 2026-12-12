// @effect-diagnostics-next-line nodeBuiltinImport:off -- Browser automation stores per-thread bindings outside the server database.
import * as NodeFSP from "node:fs/promises";
// @effect-diagnostics-next-line nodeBuiltinImport:off -- Map opaque thread ids to safe filenames.
import * as NodeCrypto from "node:crypto";
import type { ChatAttachment, ThreadId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import type { BrowserContext } from "playwright-core";

import { loadMuseAttachments, MuseAttachmentError } from "./MuseAttachments.ts";

const threadUrl = /^https:\/\/muse\.ai\/thread\/[a-f0-9-]{36}$/;
const Binding = Schema.fromJsonString(
  Schema.Struct({
    url: Schema.String.check(Schema.isPattern(threadUrl)),
  }),
);
const isMuseAttachmentError = Schema.is(MuseAttachmentError);
const decodeBinding = Schema.decodeSync(Binding);
const encodeBinding = Schema.encodeSync(Binding);

export const makeSender = Effect.fn("MuseBrowser.makeSender")(function* (config: {
  directory: string;
  attachmentsDir: string;
  setupChat: string;
  connector: string;
}) {
  const path = yield* Path.Path;
  const profile = path.join(config.directory, "profile");
  const bindings = path.join(config.directory, "bindings");
  const lock = yield* Semaphore.make(1);
  let current: BrowserContext | undefined;
  yield* Effect.addFinalizer(() =>
    Effect.promise(async () => {
      await current?.close().catch(() => undefined);
    }),
  );
  async function browser() {
    if (current) return current;
    const { chromium } = await import("playwright-core");
    const context = await chromium.launchPersistentContext(profile, {
      executablePath: chromium.executablePath(),
      chromiumSandbox: true,
      headless: true,
      args: ["--disable-sync", "--no-default-browser-check"],
    });
    current = context;
    context.on("close", () => {
      if (current === context) current = undefined;
    });
    return context;
  }
  return Effect.fn("MuseBrowser.send")(function* (
    id: ThreadId,
    ticket: string,
    text: string,
    attachments: readonly ChatAttachment[],
    authorize: () => Promise<boolean>,
    attachmentThreadId: ThreadId = id,
  ) {
    const files = yield* Effect.tryPromise({
      try: () => loadMuseAttachments(config.attachmentsDir, attachmentThreadId, attachments),
      catch: (cause) =>
        isMuseAttachmentError(cause)
          ? cause.message
          : "Could not prepare the T4 attachments for Muse.",
    });
    let stage = "open the dedicated browser";
    // Muse paints a sent message before committing it. Keep the page until the reply or cancellation.
    const page = yield* Effect.acquireRelease(
      Effect.tryPromise({
        try: async () => (await browser()).newPage(),
        catch: () =>
          "Could not open the dedicated Muse browser. Close its sign-in window before sending.",
      }).pipe(lock.withPermits(1)),
      (page) => Effect.promise(() => page.close().catch(() => undefined)),
    );
    yield* Effect.tryPromise({
      try: async (signal) => {
        await NodeFSP.mkdir(bindings, { recursive: true, mode: 0o700 });
        const file = path.join(
          bindings,
          NodeCrypto.createHash("sha256").update(id).digest("hex") + ".json",
        );
        const saved = await NodeFSP.readFile(file, "utf8").then(
          decodeBinding,
          (e: NodeJS.ErrnoException) => {
            if (e.code === "ENOENT") return undefined;
            throw e;
          },
        );
        signal.throwIfAborted();
        page.setDefaultTimeout(18000);
        stage = "verify the signed-in Muse conversation";
        const target = saved?.url ?? config.setupChat;
        await page.goto(target, { waitUntil: "domcontentloaded" });
        const chat = page.locator('[aria-label="Chat messages"]');
        await chat
          .getByText(config.connector, { exact: false })
          .first()
          .waitFor({ state: "attached" });
        if (page.url() !== target) throw new Error("Unexpected Muse conversation");
        if (!saved) {
          stage = "open a new Muse side chat";
          await page.goto("https://muse.ai/thread/new", { waitUntil: "domcontentloaded" });
        }
        stage = "verify the Muse composer";
        const input = page.locator('textarea[aria-label="Message"]');
        await input.waitFor();
        const expected = saved?.url ?? "https://muse.ai/thread/new";
        const composer = input.locator("xpath=../../..");
        const picker = composer.locator('input[type="file"]');
        const remove = composer.locator('button[aria-label="Remove attachment"]');
        const modal = page.locator('[aria-modal="true"]');
        const busy = composer.locator(
          'progress:visible,[role="progressbar"]:visible,[aria-busy="true"]:visible,[aria-label*="Uploading" i]:visible',
        );
        const extras = composer.locator('img,video,[aria-label*="Remove"]');
        if (
          page.url() !== expected ||
          (!saved && (await chat.innerText()).trim()) ||
          (await input.inputValue()) ||
          (await extras.count()) ||
          (await modal.count()) ||
          (await picker.evaluateAll((inputs) =>
            inputs.some((el) => "value" in el && Boolean(el.value)),
          ))
        )
          throw new Error("Unexpected Muse draft");
        const message = [
          "Personal request from T4. Reply once to this request with your answer as text using only the saved connector " +
            config.connector +
            ".",
          'Call t3_bridge_reply with agent "museBot", threadId "' +
            ticket +
            '", done true. No inbox, retries, or changes to permissions. If approval is required, wait for me.',
          "",
          text,
        ].join("\n");
        const checkAccess = async () => {
          signal.throwIfAborted();
          if (!(await authorize())) {
            throw new MuseAttachmentError({
              message: "Muse access changed. T4 did not press Send.",
            });
          }
          signal.throwIfAborted();
          if (page.url() !== expected) throw new Error("Unexpected Muse conversation");
        };
        let attempted = false;
        let uploading = false;
        try {
          if (files.length) {
            stage = "upload the selected attachments to Muse";
            await picker.waitFor({ state: "attached" });
          }
          await checkAccess();
          if (files.length) {
            uploading = true;
            await picker.setInputFiles(files);
            await remove.nth(files.length - 1).waitFor();
            await busy.first().waitFor({ state: "hidden" });
          }
          stage = "verify the Muse composer";
          if (page.url() !== expected || (await input.inputValue()))
            throw new Error("Unexpected Muse draft");
          await input.fill(message);
          const send = page.getByRole("button", { name: "Send", exact: true });
          await send.click({ trial: true });
          if (
            page.url() !== expected ||
            (await input.inputValue()) !== message ||
            (await modal.count()) ||
            (files.length === 0
              ? await extras.count()
              : (await remove.count()) !== files.length ||
                (await busy.count()) ||
                (await composer
                  .locator('[role="alert"]:visible,[aria-invalid="true"]:visible')
                  .count()))
          )
            throw new Error("Muse composer changed");
          await checkAccess();
          stage = "verify delivery to Muse";
          attempted = true;
          await send.click({ timeout: 1500 });
        } finally {
          // An interrupted click can still have sent the message. Only undo our own unsent draft.
          if (!attempted && page.url() === expected) {
            const draft = await input.inputValue({ timeout: 1000 }).catch(() => null);
            if (draft === message) await input.fill("", { timeout: 1000 }).catch(() => undefined);
            if (uploading && (draft === message || draft === "")) {
              const count = await remove.count().catch(() => 0);
              if (count <= files.length) {
                for (let i = count - 1; i >= 0; i--) {
                  if (page.url() !== expected) break;
                  await remove
                    .nth(i)
                    .click({ timeout: 1000 })
                    .catch(() => undefined);
                }
              }
            }
          }
        }
        await page.waitForURL(saved?.url ?? threadUrl, { waitUntil: "commit" });
        await chat.getByText(ticket, { exact: false }).first().waitFor({ state: "attached" });
        const url = page.url();
        if (!threadUrl.test(url) || url === config.setupChat || (saved && url !== saved.url))
          throw new Error("Unexpected Muse destination");
        if (!saved)
          await NodeFSP.writeFile(file, encodeBinding({ url }), { mode: 0o600, flag: "wx" });
      },
      catch: (cause) =>
        isMuseAttachmentError(cause)
          ? cause.message
          : "Could not " +
            stage +
            ". Check the dedicated Muse login and conversation before sending again.",
    });
  });
});
