// oxlint-disable-next-line effecttsgo/node-builtin-import -- compare one open file's ctime and identity before and after reading.
import * as NodeFSP from "node:fs/promises";
import type * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import * as Effect from "effect/Effect";

import { classifyPiRecoverySession, type PiRecoveryClassification } from "./reconcileSession.ts";

const ambiguous: PiRecoveryClassification = { kind: "ambiguous", missingTools: [] };

async function inspectPiRecoverySession(
  file: string,
  observedHead: string | null,
  prompt: string,
  startedAtMs: number,
): Promise<PiRecoveryClassification> {
  try {
    const handle = await NodeFSP.open(file, "r");
    try {
      const before = await handle.stat();
      if (!before.isFile() || before.size > 64 * 1024 * 1024) return ambiguous;
      const bytes = await handle.readFile();
      const after = await handle.stat();
      const current = await NodeFSP.stat(file);
      if (
        before.size !== bytes.length ||
        before.size !== after.size ||
        before.mtimeMs !== after.mtimeMs ||
        before.ctimeMs !== after.ctimeMs ||
        before.dev !== current.dev ||
        before.ino !== current.ino ||
        after.size !== current.size ||
        after.mtimeMs !== current.mtimeMs ||
        after.ctimeMs !== current.ctimeMs ||
        bytes.at(-1) !== 10
      )
        return ambiguous;
      const contents = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
      return classifyPiRecoverySession(contents, observedHead, prompt, startedAtMs);
    } finally {
      await handle.close();
    }
  } catch {
    return ambiguous;
  }
}

/** Pi does not persist the RPC prompt id, so only its session file shows whether a prompt landed. */
export const reconcilePiUnrecordedTurn: NonNullable<
  ProviderAdapter.ProviderAdapterV2["Service"]["reconcileUnrecordedTurn"]
> = Effect.fn("PiAdapterV2.reconcileUnrecordedTurn")(function* ({
  providerThread,
  text,
  sentAtMs,
}) {
  const file = providerThread.nativeThreadRef?.nativeId;
  const head = providerThread.nativeConversationHeadRef;
  const unknown = { kind: "unknown", missingToolResults: [] } as const;
  // Pi expands slash commands before storing the prompt, so the stored text cannot match.
  if (
    typeof file !== "string" ||
    providerThread.nativeThreadRef?.strength !== "strong" ||
    (head !== null && (head?.strength !== "strong" || typeof head.nativeId !== "string")) ||
    text.trim().length === 0 ||
    text.trimStart().startsWith("/")
  )
    return unknown;
  const result = yield* Effect.promise(() =>
    inspectPiRecoverySession(file, head?.nativeId ?? null, text, sentAtMs),
  );
  if (result.kind === "not_found") return { kind: "not_sent" } as const;
  if (result.kind === "completed") return { kind: "completed", location: file } as const;
  return { kind: "unknown", missingToolResults: result.missingTools } as const;
});
