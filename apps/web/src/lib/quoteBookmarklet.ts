import {
  ASSISTANT_CITATION_MAX_COMMENT_LENGTH,
  type TerminalFilterTextInput,
} from "@t3tools/contracts";

import { createContext } from "react";

export type QuoteShellInput = Omit<TerminalFilterTextInput, "cwd">;
export const QuoteShellContext = createContext<
  ((input: QuoteShellInput) => Promise<string | null>) | null
>(null);

const reviewedKey = "t3.reviewedQuoteBookmarklets";

export function reviewedBookmarklets(): string[] {
  try {
    const value: unknown = JSON.parse(localStorage.getItem(reviewedKey) ?? "[]");
    return Array.isArray(value)
      ? value.filter((item): item is string => typeof item === "string")
      : [];
  } catch {
    return [];
  }
}

export function reviewBookmarklet(source: string) {
  try {
    localStorage.setItem(
      reviewedKey,
      JSON.stringify([...new Set([source, ...reviewedBookmarklets()])].slice(0, 128)),
    );
  } catch {
    // When storage is unavailable, require another review before executing synced code.
  }
}

// Only reuse the worker's loaded modules. Each request still gets a fresh QuickJS VM.
let idleWorker: { worker: Worker; timer: number } | undefined;

export async function runQuoteBookmarklet(source: string, input: string): Promise<string | null> {
  const ready = idleWorker;
  idleWorker = undefined;
  if (ready) window.clearTimeout(ready.timer);
  const worker =
    ready?.worker ??
    new Worker(new URL("./quoteBookmarklet.worker.ts", import.meta.url), {
      type: "module",
    });
  const result = Promise.withResolvers<string | null>();
  const timeout = window.setTimeout(() => result.resolve(null), 5000);
  try {
    worker.onmessage = ({ data }: MessageEvent<unknown>) => {
      const text = typeof data === "string" ? data.trim() : "";
      result.resolve(text && text.length <= ASSISTANT_CITATION_MAX_COMMENT_LENGTH ? text : null);
    };
    worker.onerror = () => result.resolve(null);
    worker.postMessage({ code: source.trim().replace(/;$/, ""), input }, []);
    const reply = await result.promise;
    if (reply && !idleWorker) {
      worker.onmessage = null;
      worker.onerror = null;
      idleWorker = {
        worker,
        timer: window.setTimeout(() => {
          worker.terminate();
          idleWorker = undefined;
        }, 30_000),
      };
    }
    return reply;
  } finally {
    window.clearTimeout(timeout);
    if (idleWorker?.worker !== worker) worker.terminate();
  }
}
