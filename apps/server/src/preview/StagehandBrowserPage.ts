// @effect-diagnostics globalTimers:off -- Browser control deadlines also revoke the Chrome lease.
import type { StagehandBrowserRunInput } from "@t3tools/contracts";
import type { BrowserContext, CDPSession, Page } from "playwright-core";
import {
  ServerBrowserOperationError,
  invalidateRefs,
  pngSize,
  resolveTarget,
  stagehandTree,
} from "./ServerBrowserPage.ts";
import { runStagehandCode } from "./StagehandCode.ts";
import { connectStagehandMcp } from "./StagehandMcp.ts";
import { clearActionSnapshot } from "./StagehandSnapshotActions.ts";

const quoted = JSON.stringify;
type Connection = Awaited<ReturnType<typeof connectStagehandMcp>>;
interface Lease {
  readonly page: Page;
  readonly connection: Promise<Connection>;
  ready?: Connection;
  readonly lifetime: AbortController;
  readonly observing: boolean;
}

export class StagehandBrowserPage {
  private readonly leases = new WeakMap<BrowserContext, Lease>();
  private readonly generations = new WeakMap<Page, number>();
  private readonly queue = new WeakMap<BrowserContext, Promise<unknown>>();

  private readonly artifactRoot: string;

  constructor(artifactRoot: string) {
    this.artifactRoot = artifactRoot;
  }

  private closeLease(lease: Lease, abort: boolean) {
    // A still-pending Chrome command must not hold the queue. Acquisition disposes late results.
    if (abort || !lease.ready) lease.lifetime.abort();
    return lease.ready?.close().catch(() => undefined);
  }

  revoke(page: Page) {
    this.generations.set(page, (this.generations.get(page) ?? 0) + 1);
    invalidateRefs(page);
    clearActionSnapshot(page);
    const context = page.context();
    const lease = this.leases.get(context);
    if (lease?.page !== page) return;
    this.leases.delete(context);
    const closing = this.closeLease(lease, true);
    this.queue.set(context, Promise.allSettled([this.queue.get(context), closing]));
    return closing;
  }

  private withTab<A>(
    page: Page,
    cdp: CDPSession,
    deadline: number,
    run: (connection: Connection, signal: AbortSignal) => Promise<A>,
    observing = false,
  ) {
    const context = page.context();
    const generation = this.generations.get(page);
    const assertCurrent = () => {
      if (generation !== this.generations.get(page))
        throw new Error("Stagehand tab control changed.");
      if (page.isClosed()) throw new Error("The Stagehand preview tab is closed.");
    };
    const ready = this.queue.get(context) ?? Promise.resolve();
    const work = ready
      .catch(() => undefined)
      .then(async () => {
        assertCurrent();
        const remaining = Math.floor(deadline - performance.now());
        if (remaining < 1) throw new DOMException("The Stagehand request expired.", "TimeoutError");
        let lease = this.leases.get(context);
        if (lease && (lease.page !== page || lease.observing !== observing)) {
          this.leases.delete(context);
          await this.closeLease(lease, false);
          lease = undefined;
        }
        assertCurrent();
        if (!lease) {
          const lifetime = new AbortController();
          lease = {
            page,
            lifetime,
            observing,
            connection: connectStagehandMcp(
              this.artifactRoot,
              page,
              cdp,
              lifetime.signal,
              observing,
            ),
          };
          this.leases.set(context, lease);
          const pending = lease;
          void pending.connection.then(
            (connection) => {
              if (lifetime.signal.aborted) return connection.close().catch(() => undefined);
              pending.ready = connection;
            },
            () => undefined,
          );
        }
        const started = lease;
        const budget = AbortSignal.timeout(Math.max(1, Math.floor(deadline - performance.now())));
        const signal = AbortSignal.any([budget, started.lifetime.signal]);
        const expired = Promise.withResolvers<never>();
        const onAbort = () =>
          expired.reject(
            budget.aborted
              ? new DOMException(
                  "Stagehand did not finish before the browser deadline.",
                  "TimeoutError",
                )
              : signal.reason,
          );
        signal.addEventListener("abort", onAbort, { once: true });
        const release = async (invalidate = true) => {
          if (this.leases.get(context) === started) this.leases.delete(context);
          if (invalidate) {
            invalidateRefs(page);
            clearActionSnapshot(page);
          }
          await this.closeLease(started, invalidate);
        };
        try {
          return await Promise.race([
            started.connection.then((connection) => {
              signal.throwIfAborted();
              if (this.leases.get(context) !== started)
                throw new Error("Stagehand tab control changed.");
              return run(connection, signal);
            }),
            expired.promise,
          ]);
        } catch (error) {
          if (signal.aborted) {
            // A timed-out MCP reply cannot leave the extension issuing more commands.
            await release();
          } else if (this.leases.get(context) === started) {
            void started.connection.catch(() => {
              if (this.leases.get(context) === started) this.leases.delete(context);
            });
          }
          throw error;
        } finally {
          signal.removeEventListener("abort", onAbort);
          if (observing) await release(false);
        }
      });
    this.queue.set(context, work);
    return work;
  }

  private async text(
    connection: Connection,
    signal: AbortSignal,
    name: "run" | "snapshot",
    args = {},
  ) {
    const result = await connection.call(name, args, signal);
    if (result.type !== "text") throw new Error("Stagehand returned a non-text result.");
    return result.text;
  }

  private run<A>(connection: Connection, signal: AbortSignal, code: string): Promise<A> {
    return this.text(connection, signal, "run", { code }).then((result) => JSON.parse(result) as A);
  }

  prepare(page: Page, cdp: CDPSession, deadline: number) {
    return this.withTab(page, cdp, deadline, () => Promise.resolve());
  }

  navigate(page: Page, cdp: CDPSession, url: string, deadline: number) {
    // The trusted goto can finish its readiness checks after the user dismisses a dialog.
    return this.withTab(page, cdp, deadline, (connection, signal) =>
      this.run(
        connection,
        signal,
        `await page.goto(${quoted(url)}, {
          waitUntil: "domcontentloaded",
          timeout: ${Math.max(1, Math.floor(deadline - performance.now()))}
        });`,
      ),
    );
  }

  snapshot(
    page: Page,
    cdp: CDPSession,
    includeIframes: boolean,
    deadline: number,
    observing: boolean,
  ) {
    return this.withTab(
      page,
      cdp,
      deadline,
      (connection, signal) =>
        stagehandTree(page, cdp, includeIframes, (frames) =>
          this.text(connection, signal, "snapshot", { includeIframes: frames }),
        ),
      observing,
    );
  }

  screenshot(page: Page, cdp: CDPSession, fullPage: boolean, deadline: number, observing: boolean) {
    return this.withTab(
      page,
      cdp,
      deadline,
      async (connection, signal) => {
        const result = await connection.call("screenshot", { fullPage }, signal);
        if (result.type !== "image" || result.mimeType !== "image/png") {
          throw new Error("Stagehand returned an unexpected screenshot format.");
        }
        return { data: result.data, mimeType: "image/png" as const, ...pngSize(result.data) };
      },
      observing,
    );
  }

  runNative(
    page: Page,
    cdp: CDPSession,
    input: StagehandBrowserRunInput,
    deadline: number,
    dialog: AbortSignal,
  ) {
    return this.withTab(page, cdp, deadline, (connection, signal) =>
      connection.duringRun(dialog, async () => {
        const value =
          input.code !== undefined
            ? await runStagehandCode(input.code, {
                signal: AbortSignal.any([signal, dialog]),
                url: page.url(),
                dispatch: (trustedCode) => this.run(connection, signal, trustedCode),
              })
            : (JSON.parse(
                await this.text(connection, signal, "run", {
                  actions: input.actions?.map((action) => {
                    const target = resolveTarget(page, `aria-ref=${action.id}`);
                    if (!("ref" in target)) throw new Error("Use a browser_snapshot ID.");
                    return { ...action, id: target.ref };
                  }),
                }),
              ) as unknown);
        const json = JSON.stringify(value ?? null);
        if (Buffer.byteLength(json) > 64_000)
          throw new ServerBrowserOperationError({
            tag: "PreviewAutomationResultTooLargeError",
            message: "Return a smaller value from browser_run.",
            detail: { maximumBytes: 64_000 },
          });
        return value ?? null;
      }),
    );
  }
}
