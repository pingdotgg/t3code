import {
  type AuthMcpClientAccess,
  type EnvironmentId,
  type PeerLinkCreateInput,
  type ScopedThreadRef,
} from "@t3tools/contracts";
import * as Option from "effect/Option";
import * as Result from "effect/Result";
import { AsyncResult, Atom, type AtomRegistry } from "effect/reactivity";
import { msg } from "gt-i18n";
import type { M } from "gt-i18n";

import type { EnvironmentPresentation } from "../connection/presentation.ts";
import type { EnvironmentRegistry } from "../connection/registry.ts";
import { errorDisplayMessage } from "../errors/translatable.ts";
import { handoffLinkDefaultAccess } from "../handoffRequest.ts";
import { linkBatchFailureLabel, linkWithMintedCode } from "../linkBatch.ts";
import { linkableMachines, offersLinkedEnvironments } from "../linkRequest.ts";
import type {
  createPeerLinkEnvironmentAtoms,
  createThreadHandoffEnvironmentAtoms,
} from "./peerLinks.ts";
import { isAtomCommandInterrupted, runAtomCommand, squashAtomCommandFailure } from "./runtime.ts";

/**
 * What "Move to cloud" does for a thread: `move` starts it, `connect` links the cloud first, and
 * `choose` opens the machine picker, since several clouds are linked.
 */
export type CloudMove =
  | {
      readonly kind: "move" | "connect";
      readonly environmentId: EnvironmentId;
      readonly label: string;
    }
  | { readonly kind: "choose" };

export const CLOUD_SUBAGENTS_LABEL = msg("Run subagents in the cloud");
export const CLOUD_SUBAGENTS_DESCRIPTION = msg(
  "Subagents work on your cloud machines instead of this computer. Each starts from your current code, including edits you have not committed, and its changes come back here.",
);

export const MOVE_TO_CLOUD_LABEL = msg("Move to cloud");

/** What a move to any machine leaves, for the notice of a move under way. */
export const HANDOFF_STAYS_BEHIND = msg(
  "Running processes and ignored files, such as node_modules and .env, stay behind.",
);

export interface CloudMoveUi {
  readonly resolve: M;
  readonly confirm: (request: {
    readonly title: string;
    readonly message: string;
    readonly confirmText: string;
  }) => Promise<boolean>;
  /** The move was sent. The thread's own notice shows how it goes. */
  readonly started: (label: string) => void;
  readonly failed: (title: string, detail: string) => void;
}

export type SubagentClouds = ReadonlyMap<EnvironmentId, CloudMove>;

/**
 * Whether subagents of these computers run in a cloud: on needs the setting and a link. Null when
 * the computers differ.
 */
export function subagentsRunInCloud(
  clouds: SubagentClouds,
  computers: ReadonlyArray<{
    readonly environmentId: EnvironmentId;
    readonly subagentsInCloud: boolean;
  }>,
): boolean | null {
  const values = new Set(
    computers.map(
      ({ environmentId, subagentsInCloud }) =>
        subagentsInCloud && clouds.get(environmentId)?.kind !== "connect",
    ),
  );
  return values.size === 1 ? [...values][0]! : null;
}

const sameCloudMove = (left: CloudMove | null, right: CloudMove | null) =>
  left === right ||
  (left !== null &&
    right !== null &&
    left.kind === right.kind &&
    (left.kind === "choose" ||
      right.kind === "choose" ||
      (left.environmentId === right.environmentId && left.label === right.label)));

export function createCloudMoves<R, E>(input: {
  readonly registry: AtomRegistry.AtomRegistry;
  readonly presentationsAtom: Atom.Atom<ReadonlyMap<EnvironmentId, EnvironmentPresentation>>;
  readonly peerLinks: Pick<
    ReturnType<typeof createPeerLinkEnvironmentAtoms<EnvironmentRegistry | R, E>>,
    "names" | "link"
  >;
  readonly handoff: Pick<
    ReturnType<typeof createThreadHandoffEnvironmentAtoms<EnvironmentRegistry | R, E>>,
    "start"
  >;
  readonly mint: (
    environmentId: EnvironmentId,
    access: AuthMcpClientAccess,
  ) => Promise<Result.Result<string, unknown>>;
}) {
  const { registry, presentationsAtom, peerLinks, handoff } = input;

  /** What the action does for threads of `environmentId`, or null while it is not offered. */
  const cloudMoveAtom = Atom.family((environmentId: EnvironmentId) =>
    Atom.make((get): CloudMove | null => {
      const previous = Option.getOrNull(get.self<CloudMove | null>());
      const next = ((): CloudMove | null => {
        const presentations = get(presentationsAtom);
        const config = presentations.get(environmentId)?.serverConfig;
        if (
          !offersLinkedEnvironments(config) ||
          // A thread in the cloud leaves it through the machine picker.
          config?.environment.capabilities.cloudThreads === true ||
          !get(handoff.start.permissionAtom(environmentId))
        ) {
          return null;
        }
        const names = AsyncResult.getOrElse(
          get(peerLinks.names({ environmentId, input: {} })),
          () => null,
        );
        // Unknown yet: offering to connect could replace a link that works.
        if (names === null) return null;
        const clouds = [...presentations].filter(
          ([id, { serverConfig }]) =>
            id !== environmentId && serverConfig?.environment.capabilities.cloudThreads === true,
        );
        // A server from before `cloudThreads` does not say which of its links is a cloud.
        const linked = names.links.filter(
          (link) => link.cloudThreads === true || clouds.some(([id]) => id === link.environmentId),
        );
        const [only] = linked;
        if (linked.length > 1) return { kind: "choose" };
        if (only !== undefined) {
          return {
            kind: "move",
            environmentId: only.environmentId,
            label: presentations.get(only.environmentId)?.entry.target.label ?? only.label,
          };
        }
        // Linking uses this client's own session in the cloud, so it has to be connected.
        const known = clouds.find(([, { connection }]) => connection.phase === "connected");
        return known !== undefined && get(peerLinks.link.permissionAtom(environmentId))
          ? { kind: "connect", environmentId: known[0], label: known[1].entry.target.label }
          : null;
      })();
      return sameCloudMove(previous, next) ? previous : next;
    }).pipe(Atom.withLabel(`cloud-move:${environmentId}`)),
  );

  /** Links the cloud to a computer, or says why it could not. */
  const linkCloud = async (
    environmentId: EnvironmentId,
    cloudId: EnvironmentId,
    m: M,
  ): Promise<string | null> => {
    const machine = linkableMachines({
      environments: [...registry.get(presentationsAtom)].map(([id, presentation]) => ({
        ...presentation,
        environmentId: id,
      })),
      threadEnvironmentId: environmentId,
      links: [],
      connect: new Map(),
    }).find((candidate) => candidate.environmentId === cloudId);
    const linked =
      machine === undefined
        ? ({ kind: "failed", failure: "unreachable", detail: null } as const)
        : await linkWithMintedCode({
            machine,
            access: handoffLinkDefaultAccess(machine),
            mint: input.mint,
            link: async (create: PeerLinkCreateInput) => {
              const result = await runAtomCommand(
                registry,
                peerLinks.link,
                { environmentId, input: create },
                // The failure cause holds the request, and with it the code.
                { reportFailure: false, reportDefect: false },
              );
              return result._tag === "Success"
                ? Result.succeed(result.value)
                : Result.fail(squashAtomCommandFailure(result));
            },
          });
    return linked.kind === "failed"
      ? (linked.detail ?? linkBatchFailureLabel(linked.failure, m))
      : null;
  };

  return {
    /**
     * The computers that can run subagents in a cloud, with that cloud. `connect` means it has to
     * be linked first. A computer without a cloud, or on an older server, is left out.
     */
    subagentCloudsAtom: Atom.make((get): SubagentClouds => {
      const clouds = new Map<EnvironmentId, CloudMove>();
      for (const [environmentId, { serverConfig }] of get(presentationsAtom)) {
        if (serverConfig?.environment.capabilities.cloudSubagents !== true) continue;
        const cloud = get(cloudMoveAtom(environmentId));
        if (cloud !== null) clouds.set(environmentId, cloud);
      }
      return clouds;
    }).pipe(Atom.withLabel("cloud:subagents")),
    /** Before the switch goes on: links the cloud where it is not yet, when the user agrees. */
    linkForSubagents: async (
      environmentIds: ReadonlyArray<EnvironmentId>,
      ui: Pick<CloudMoveUi, "resolve" | "confirm" | "failed">,
    ): Promise<boolean> => {
      const m = ui.resolve;
      const presentations = registry.get(presentationsAtom);
      const missing = environmentIds.flatMap((environmentId) => {
        const cloud = registry.get(cloudMoveAtom(environmentId));
        return cloud?.kind === "connect"
          ? [
              {
                environmentId,
                label: presentations.get(environmentId)?.entry.target.label ?? "",
                cloud,
              },
            ]
          : [];
      });
      const [first] = missing;
      if (first === undefined) return true;
      const cloud = first.cloud.label;
      const agreed = await ui.confirm({
        title: m(msg`Connect to ${{ cloud }}?`),
        message: m(
          msg`This links ${{ machines: missing.map(({ label }) => label).join(", ") }} to ${{ cloud }}, with full access for its agents there, so subagents can run in it.`,
        ),
        confirmText: m(msg("Connect")),
      });
      if (!agreed) return false;
      for (const computer of missing) {
        const failure = await linkCloud(computer.environmentId, computer.cloud.environmentId, m);
        if (failure !== null) {
          ui.failed(m(msg`Could not link ${{ machine: computer.label }} to ${{ cloud }}`), failure);
          return false;
        }
      }
      return true;
    },
    cloudMoveAtom,
    /** Every environment's answer. Mounted by the app, so a menu has it when it opens. */
    cloudMovesAtom: Atom.make(
      (get) =>
        new Map([...get(presentationsAtom).keys()].map((id) => [id, get(cloudMoveAtom(id))])),
    ).pipe(Atom.withLabel("cloud-move:all")),
    /** Moves `thread` to the cloud, after linking it when the user agrees to that. */
    moveToCloud: async (
      thread: ScopedThreadRef,
      move: Extract<CloudMove, { readonly environmentId: EnvironmentId }>,
      ui: CloudMoveUi,
    ): Promise<void> => {
      const m = ui.resolve;
      const { environmentId } = thread;
      const cloud = move.label;
      const failed = (detail: string) =>
        ui.failed(m(msg`Could not move the thread to ${{ machine: cloud }}`), detail);
      if (move.kind === "connect") {
        const presentations = registry.get(presentationsAtom);
        const agreed = await ui.confirm({
          title: m(msg`Connect to ${{ cloud }}?`),
          message: m(
            msg`This links ${{ machine: presentations.get(environmentId)?.entry.target.label ?? "" }} to ${{ cloud }}, with full access for its agents there, then moves the thread.`,
          ),
          confirmText: m(msg("Connect and move")),
        });
        if (!agreed) return;
        const failure = await linkCloud(environmentId, move.environmentId, m);
        if (failure !== null) {
          failed(failure);
          return;
        }
      }
      ui.started(cloud);
      const result = await runAtomCommand(
        registry,
        handoff.start,
        {
          environmentId,
          input: { threadId: thread.threadId, environmentId: move.environmentId },
        },
        { reportFailure: false },
      );
      if (result._tag !== "Failure" || isAtomCommandInterrupted(result)) return;
      failed(errorDisplayMessage(squashAtomCommandFailure(result), m) ?? "");
    },
  };
}
