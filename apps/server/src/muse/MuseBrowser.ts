// @effect-diagnostics-next-line nodeBuiltinImport:off -- Browser automation stores per-thread bindings outside the server database.
import * as NodeFSP from "node:fs/promises";
// @effect-diagnostics-next-line nodeBuiltinImport:off -- Map opaque thread ids to safe filenames.
import * as NodeCrypto from "node:crypto";
// @effect-diagnostics-next-line nodeBuiltinImport:off -- Resolve file-backed playwright-core inside Node SEA executables.
import * as NodeModule from "node:module";
import type { ChatAttachment, ThreadId } from "@t3tools/contracts";
import type { DirectTask } from "@t3tools/provider-agent-bridge/server/AgentBridgeHub";
import * as Effect from "effect/Effect";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import type { BrowserContext, Page } from "playwright-core";

import { loadMuseAttachments, MuseAttachmentError } from "./MuseAttachments.ts";

// Playwright needs its files on disk. createRequire also resolves it from a Node SEA executable.
const requirePlaywright = NodeModule.createRequire(import.meta.url);
const loadPlaywright = () =>
  requirePlaywright("playwright-core") as typeof import("playwright-core");

const threadUrl = /^https:\/\/muse\.ai\/thread\/[a-f0-9-]{36}$/;
const Binding = Schema.fromJsonString(
  Schema.Struct({
    url: Schema.String.check(Schema.isPattern(threadUrl)),
  }),
);
const isMuseAttachmentError = Schema.is(MuseAttachmentError);
const decodeBinding = Schema.decodeSync(Binding);
const encodeBinding = Schema.encodeSync(Binding);

const APPROVE_BUTTON_RE =
  /^(approve|allow|allow once|allow always|allow for (this )?session|confirm|accept|yes,?\s*allow|yes)$/i;
const DECLINE_BUTTON_RE =
  /^(deny|reject|decline|don'?t allow|do not allow|cancel|block|disallow|no)$/i;
const APPROVAL_POLL_INTERVAL = "1500 millis";
const APPROVAL_ACCEPT_ATTR = "data-t4-muse-approval-accept";
const APPROVAL_DECLINE_ATTR = "data-t4-muse-approval-decline";

export function isMuseApproveButtonLabel(label: string): boolean {
  return APPROVE_BUTTON_RE.test(label.trim().replace(/\s+/g, " "));
}

export function isMuseDeclineButtonLabel(label: string): boolean {
  return DECLINE_BUTTON_RE.test(label.trim().replace(/\s+/g, " "));
}

export function summarizeMuseApprovalPrompt(input: {
  readonly lines: ReadonlyArray<string>;
  readonly acceptLabel: string;
  readonly declineLabel: string;
}): { readonly action: string; readonly reason: string | undefined } {
  const buttonLabels = new Set([
    input.acceptLabel.trim().toLowerCase(),
    input.declineLabel.trim().toLowerCase(),
  ]);
  const cleaned = input.lines
    .map((line) => line.trim().replace(/\s+/g, " "))
    .filter((line) => line.length > 0 && !buttonLabels.has(line.toLowerCase()));
  const first = cleaned[0] ?? "Approve Muse action";
  const rest = cleaned.slice(1).join("\n");
  return {
    action: first.slice(0, 240),
    reason: rest.length > 0 ? rest.slice(0, 500) : undefined,
  };
}

interface BrowserElement {
  readonly disabled?: boolean;
  readonly innerText?: string;
  readonly textContent: string | null;
  readonly parentElement: BrowserElement | null;
  getAttribute(name: string): string | null;
  setAttribute(name: string, value: string): void;
  removeAttribute(name: string): void;
  getBoundingClientRect(): { readonly width: number; readonly height: number };
  closest(selector: string): BrowserElement | null;
  contains(other: BrowserElement): boolean;
  querySelectorAll(selector: string): Iterable<BrowserElement>;
}

interface BrowserDocument {
  querySelector(selector: string): BrowserElement | null;
  querySelectorAll(selector: string): Iterable<BrowserElement>;
}

interface BrowserGlobal {
  readonly document: BrowserDocument;
  getComputedStyle(el: BrowserElement): {
    readonly display: string;
    readonly visibility: string;
    readonly opacity: string;
  };
}

interface DetectedMuseApproval {
  readonly token: string;
  readonly signature: string;
  readonly action: string;
  readonly reason: string | undefined;
}

async function detectMuseApprovalPrompt(
  page: Page,
  expectedUrl: string,
): Promise<DetectedMuseApproval | null> {
  if (page.url() !== expectedUrl) return null;
  const token = NodeCrypto.randomUUID();
  const found = await page
    .evaluate(
      ({ token, acceptAttr, declineAttr }) => {
        const browser = globalThis as unknown as BrowserGlobal;
        const doc = browser.document;
        const approveRe =
          /^(approve|allow|allow once|allow always|allow for (this )?session|confirm|accept|yes,?\s*allow|yes)$/i;
        const declineRe =
          /^(deny|reject|decline|don'?t allow|do not allow|cancel|block|disallow|no)$/i;

        const isVisible = (el: BrowserElement): boolean => {
          const style = browser.getComputedStyle(el);
          if (style.display === "none" || style.visibility === "hidden" || style.opacity === "0") {
            return false;
          }
          const rect = el.getBoundingClientRect();
          return rect.width > 0 && rect.height > 0;
        };

        const isDisabled = (el: BrowserElement): boolean =>
          el.disabled === true || el.getAttribute("aria-disabled") === "true";

        const labelOf = (el: BrowserElement): string =>
          (el.innerText || el.getAttribute("aria-label") || el.textContent || "")
            .trim()
            .replace(/\s+/g, " ");

        const composerInput = doc.querySelector('textarea[aria-label="Message"]');
        const composerRoot =
          composerInput?.closest("form") ?? composerInput?.parentElement?.parentElement;

        const scopes: BrowserElement[] = [
          ...Array.from(doc.querySelectorAll('[aria-modal="true"]')),
          ...Array.from(doc.querySelectorAll('[aria-label="Chat messages"]')),
        ];

        for (const scope of scopes) {
          if (!isVisible(scope)) continue;
          const buttons = Array.from(scope.querySelectorAll('button, [role="button"]')).filter(
            (btn) =>
              isVisible(btn) &&
              !isDisabled(btn) &&
              !(composerRoot !== null && composerRoot !== undefined && composerRoot.contains(btn)),
          );
          const accepts = buttons.filter((btn) => approveRe.test(labelOf(btn)));
          const declines = buttons.filter((btn) => declineRe.test(labelOf(btn)));
          if (accepts.length === 0 || declines.length === 0) continue;

          // Pick the deepest shared container (typically the approval card or modal) for the latest pair.
          let best: {
            accept: BrowserElement;
            decline: BrowserElement;
            container: BrowserElement;
            depth: number;
          } | null = null;
          for (const accept of accepts.slice().reverse()) {
            for (const decline of declines.slice().reverse()) {
              let ancestor: BrowserElement | null = accept.parentElement;
              let depth = 0;
              while (ancestor && ancestor !== scope.parentElement) {
                if (ancestor.contains(decline)) {
                  if (!best || depth < best.depth) {
                    best = { accept, decline, container: ancestor, depth };
                  }
                  break;
                }
                ancestor = ancestor.parentElement;
                depth += 1;
              }
            }
          }
          if (!best) continue;

          // Clear previous markers and tag the exact pair for Playwright to click safely.
          for (const prev of doc.querySelectorAll(`[${acceptAttr}]`)) {
            prev.removeAttribute(acceptAttr);
          }
          for (const prev of doc.querySelectorAll(`[${declineAttr}]`)) {
            prev.removeAttribute(declineAttr);
          }
          best.accept.setAttribute(acceptAttr, token);
          best.decline.setAttribute(declineAttr, token);

          const acceptLabel = labelOf(best.accept);
          const declineLabel = labelOf(best.decline);
          const rawText = best.container.innerText || best.container.textContent || "";
          const lines = rawText
            .split(/\r?\n/)
            .map((line) => line.trim())
            .filter(Boolean);
          return {
            acceptLabel,
            declineLabel,
            lines,
          };
        }
        return null;
      },
      {
        token,
        acceptAttr: APPROVAL_ACCEPT_ATTR,
        declineAttr: APPROVAL_DECLINE_ATTR,
      },
    )
    .catch(() => null);

  if (!found) return null;
  const summary = summarizeMuseApprovalPrompt(found);
  return {
    token,
    signature: `${summary.action}\n${summary.reason ?? ""}`,
    action: summary.action,
    reason: summary.reason,
  };
}

async function isMuseApprovalStillVisible(
  page: Page,
  expectedUrl: string,
  token: string,
): Promise<boolean> {
  if (page.url() !== expectedUrl) return false;
  return page
    .locator(`[${APPROVAL_ACCEPT_ATTR}="${token}"]`)
    .first()
    .isVisible()
    .catch(() => false);
}

const watchMuseApprovals = Effect.fn("MuseBrowser.watchApprovals")(function* (input: {
  readonly page: Page;
  readonly expectedUrl: string;
  readonly requestApproval: NonNullable<DirectTask["requestApproval"]>;
  readonly notice?: DirectTask["notice"];
}) {
  let lastHandledSignature: string | null = null;
  while (true) {
    yield* Effect.sleep(APPROVAL_POLL_INTERVAL);
    const detected = yield* Effect.tryPromise({
      try: () => detectMuseApprovalPrompt(input.page, input.expectedUrl),
      catch: () => null,
    }).pipe(Effect.orElseSucceed(() => null));

    if (!detected) {
      lastHandledSignature = null;
      continue;
    }
    if (detected.signature === lastHandledSignature) continue;

    const handle = yield* input.requestApproval({
      action: detected.action,
      reason: detected.reason,
    });

    const waitForExternalClear: Effect.Effect<"cleared"> = Effect.gen(function* () {
      while (true) {
        yield* Effect.sleep(APPROVAL_POLL_INTERVAL);
        const stillVisible = yield* Effect.tryPromise({
          try: () => isMuseApprovalStillVisible(input.page, input.expectedUrl, detected.token),
          catch: () => false,
        }).pipe(Effect.orElseSucceed(() => false));
        if (!stillVisible) return "cleared" as const;
      }
    });

    const outcome = yield* Effect.raceFirst(
      handle.decision.pipe(Effect.map((result) => ({ _tag: "decided" as const, result }))),
      waitForExternalClear.pipe(Effect.map(() => ({ _tag: "cleared" as const }))),
    );

    if (outcome._tag === "cleared") {
      yield* handle.cancel;
      lastHandledSignature = null;
      continue;
    }

    const attr =
      outcome.result.decision === "accept" ? APPROVAL_ACCEPT_ATTR : APPROVAL_DECLINE_ATTR;
    const clicked = yield* Effect.tryPromise({
      try: async () => {
        if (input.page.url() !== input.expectedUrl) return false;
        const button = input.page.locator(`[${attr}="${detected.token}"]`).first();
        if (!(await button.isVisible())) return false;
        await button.click({ timeout: 5000 });
        return true;
      },
      catch: () => false,
    }).pipe(Effect.orElseSucceed(() => false));

    lastHandledSignature = detected.signature;
    if (input.notice) {
      if (clicked) {
        yield* input.notice(
          outcome.result.decision === "accept" ? "Approved in Muse." : "Declined in Muse.",
          "info",
        );
      } else {
        yield* input.notice(
          "Could not click the approval button in Muse. Check Muse to confirm.",
          "warning",
        );
      }
    }
  }
});

export const makeSender = Effect.fn("MuseBrowser.makeSender")(function* (config: {
  directory: string;
  attachmentsDir: string;
  setupChat: string;
  connector: string;
  loadPlaywright?: () => typeof import("playwright-core");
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
    const { chromium } = (config.loadPlaywright ?? loadPlaywright)();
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
    callbacks?: {
      readonly requestApproval?: DirectTask["requestApproval"];
      readonly notice?: DirectTask["notice"];
    },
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
    const sentUrl = yield* Effect.tryPromise({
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
        return url;
      },
      catch: (cause) =>
        isMuseAttachmentError(cause)
          ? cause.message
          : "Could not " +
            stage +
            ". Check the dedicated Muse login and conversation before sending again.",
    });
    if (callbacks?.requestApproval) {
      yield* watchMuseApprovals({
        page,
        expectedUrl: sentUrl,
        requestApproval: callbacks.requestApproval,
        ...(callbacks.notice ? { notice: callbacks.notice } : {}),
      }).pipe(Effect.forkScoped);
    }
  });
});
