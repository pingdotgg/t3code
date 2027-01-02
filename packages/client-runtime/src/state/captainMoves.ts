import type { AuthMcpClientAccess } from "@t3tools/contracts/auth";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import type { PeerLinkCreateInput } from "@t3tools/contracts/peerLink";
import type { ServerConfig } from "@t3tools/contracts/server";
import type * as Result from "effect/Result";
import { msg, type M } from "gt-i18n";

import { linkBatchFailureLabel, linkWithMintedCode } from "../linkBatch.ts";
import type { LinkableMachine } from "../linkRequest.ts";
import {
  type AtomCommandResult,
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "./runtime.ts";

/** Moves threads to a captain, or back from the one that runs them. Either can be elsewhere. */
export type CaptainMove = { readonly to: ScopedThreadRef } | { readonly from: ScopedThreadRef };

/** The machines whose captains take over threads on other machines, and whose threads can go. */
export const captainClaimEnvironments = (
  configs: ReadonlyMap<EnvironmentId, Pick<ServerConfig, "environment">>,
): ReadonlySet<EnvironmentId> =>
  new Set(
    [...configs].flatMap(([id, config]) =>
      config.environment.capabilities.captainClaims === true ? [id] : [],
    ),
  );

/** A link the captain's machine needs before it can run threads on the other one. */
export interface CaptainLinkNeed {
  readonly captainEnvironmentId: EnvironmentId;
  readonly threadEnvironmentId: EnvironmentId;
}

/** Below full access a machine changes only the threads its own link started. */
const CAPTAIN_LINK_ACCESS: AuthMcpClientAccess = "full-access";

const LINK_REASONS = new Set(["link_missing", "link_expired", "link_access"]);

const needsLink = (result: CaptainMoveResult): boolean => {
  if (result._tag !== "Failure" || isAtomCommandInterrupted(result)) return false;
  const failure = squashAtomCommandFailure(result);
  return (
    typeof failure === "object" &&
    failure !== null &&
    "_tag" in failure &&
    failure._tag === "CaptainLinkedThreadError" &&
    "reason" in failure &&
    LINK_REASONS.has(String(failure.reason))
  );
};

/** `Declined`: the user did not want the link, so there is nothing to report. */
export type CaptainMoveResult = AtomCommandResult<unknown, unknown> | { readonly _tag: "Declined" };

export interface CaptainMoveClient {
  /** `thread.captain.assign` on the thread's own machine. */
  readonly assign: (
    thread: ScopedThreadRef,
    move:
      | { readonly to: ScopedThreadRef["threadId"] }
      | { readonly from: ScopedThreadRef["threadId"] }
      | { readonly release: string | undefined },
  ) => Promise<AtomCommandResult<unknown, unknown>>;
  /** Asks the captain's machine to move a thread on another one. */
  readonly moveLinked: (
    captain: ScopedThreadRef,
    thread: ScopedThreadRef,
    move: "take" | "give_back",
  ) => Promise<AtomCommandResult<{ readonly settled: boolean }, unknown>>;
  /** The takeover a thread is under now, as its own machine last said. */
  readonly claimOf: (thread: ScopedThreadRef) => string | undefined;
  /** Asks the user to make the link. Resolves to whether to try the move again. */
  readonly offerLink: (need: CaptainLinkNeed) => Promise<boolean>;
}

async function sendOne(
  thread: ScopedThreadRef,
  move: CaptainMove,
  client: CaptainMoveClient,
): Promise<AtomCommandResult<unknown, unknown>> {
  const captain = "to" in move ? move.to : move.from;
  if (captain.environmentId === thread.environmentId) {
    return client.assign(
      thread,
      "to" in move ? { to: captain.threadId } : { from: captain.threadId },
    );
  }
  if ("to" in move) return client.moveLinked(captain, thread, "take");
  // Read before the call: a release that gets through takes it off the thread.
  const release = client.claimOf(thread);
  const asked = await client.moveLinked(captain, thread, "give_back");
  if (asked._tag === "Success" ? asked.value.settled : isAtomCommandInterrupted(asked)) {
    return asked;
  }
  // The captain's machine is off, or cannot reach the thread's. This client may reach it.
  return client.assign(thread, { release });
}

/**
 * Sends each thread's move, in the order given. Threads that only lack a link wait for one
 * question to the user, then go again.
 */
export async function sendCaptainMoves(
  threads: ReadonlyArray<ScopedThreadRef>,
  move: CaptainMove,
  client: CaptainMoveClient,
): Promise<ReadonlyArray<CaptainMoveResult>> {
  const results: CaptainMoveResult[] = await Promise.all(
    threads.map((thread) => sendOne(thread, move, client)),
  );
  if (!("to" in move)) return results;
  const lacking = Map.groupBy(
    threads.flatMap((thread, index) => (needsLink(results[index]!) ? [{ thread, index }] : [])),
    ({ thread }) => thread.environmentId,
  );
  for (const [threadEnvironmentId, blocked] of lacking) {
    const again = await client.offerLink({
      captainEnvironmentId: move.to.environmentId,
      threadEnvironmentId,
    });
    await Promise.all(
      blocked.map(async ({ thread, index }) => {
        results[index] = again ? await sendOne(thread, move, client) : { _tag: "Declined" };
      }),
    );
  }
  return results;
}

/** What the popup says. `source` is the captain's machine, which gets to use `target`. */
export const captainLinkOffer = (
  { source, target }: { readonly source: string; readonly target: string },
  resolve: M,
) => ({
  title: resolve(msg`Link ${{ source }} to ${{ target }}?`),
  message: resolve(
    msg`This captain runs on ${{ source }} and the thread is on ${{ target }}. To run threads there, ${{ source }} needs a link with full access: every agent on ${{ source }} can then work on ${{ target }} as you. You can revoke it in Settings on ${{ target }}.`,
  ),
  confirm: resolve(msg("Link and move")),
  another: resolve(msg("Link another way")),
  cancel: resolve(msg("Cancel")),
});

/**
 * Makes that link with a code minted on the target by this client's own session. Resolves to null
 * once linked, else to why not, in words for the user.
 */
export async function linkForCaptain(
  input: {
    readonly names: Parameters<typeof captainLinkOffer>[0];
    /** Undefined when this client does not know the target. */
    readonly machine: Pick<LinkableMachine, "environmentId" | "label" | "urls"> | undefined;
    readonly mint: (
      environmentId: EnvironmentId,
      access: AuthMcpClientAccess,
    ) => Promise<Result.Result<string, unknown>>;
    readonly link: (input: PeerLinkCreateInput) => Promise<Result.Result<unknown, unknown>>;
  },
  resolve: M,
): Promise<string | null> {
  if (input.machine === undefined || input.machine.urls.length === 0) {
    return resolve(
      msg`This app has no address for ${{ target: input.names.target }} that another machine can reach.`,
    );
  }
  const outcome = await linkWithMintedCode({
    machine: input.machine,
    access: CAPTAIN_LINK_ACCESS,
    mint: input.mint,
    link: input.link,
  });
  return outcome.kind === "linked"
    ? null
    : (outcome.detail ?? linkBatchFailureLabel(outcome.failure, resolve));
}

/**
 * The popup of the phone apps: asks, links, and on a failure says why and offers the link form.
 * Resolves to whether the link was made; from the form, the user moves the thread again.
 */
export async function offerCaptainLinkWithAlert(
  input: Parameters<typeof linkForCaptain>[0] & {
    /** Resolves to the index of the button pressed. */
    readonly ask: (
      title: string,
      message: string,
      buttons: ReadonlyArray<{ readonly title: string; readonly cancel?: true }>,
    ) => Promise<number>;
    readonly openForm: () => void;
  },
  resolve: M,
): Promise<boolean> {
  const offer = captainLinkOffer(input.names, resolve);
  const cancel = { title: offer.cancel, cancel: true } as const;
  if ((await input.ask(offer.title, offer.message, [cancel, { title: offer.confirm }])) !== 1) {
    return false;
  }
  const failed = await linkForCaptain(input, resolve);
  if (failed === null) return true;
  const title = resolve(msg("Could not link the machines"));
  if ((await input.ask(title, failed, [cancel, { title: offer.another }])) === 1) input.openForm();
  return false;
}

/** The link form as the popup opens it: that machine, at the access a captain needs. */
export const captainLinkDraft = (threadEnvironmentId: EnvironmentId) => ({
  choice: threadEnvironmentId,
  address: "",
  access: CAPTAIN_LINK_ACCESS,
});
