/**
 * Publishing a copy of a conversation to the CabriCode cloud. Everything leaves the machine through
 * the allowlist and the cleaning here, so nothing else may build a create request.
 */
import {
  AuthOrchestrationReadScope,
  type AuthSessionState,
  sessionGrantsScope,
} from "@t3tools/contracts/auth";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import {
  CabriCodeAuthError,
  CabriCodeCloudApi,
  type CabriCodeOrgId,
  type CabriCodeRepoKey,
  type CabriCodeSharedThreadContent,
  type CabriCodeSharedThreadCreateInput,
  type CabriCodeSharedThreadItem,
  type CabriCodeSharedThreadListQuery,
  type CabriCodeSharedThreadVisibility,
  SHARED_THREAD_MAX_BYTES,
  SHARED_THREAD_TITLE_MAX_LENGTH,
} from "@t3tools/contracts/cabricodeCloud";
import type {
  OrchestrationV2ThreadTranscript,
  OrchestrationV2TurnItem,
} from "@t3tools/contracts/orchestrationV2";
import type { ServerConfig } from "@t3tools/contracts/server";
import { sanitizeSharedText } from "@t3tools/shared/cabricodeSharedText";
import { normalizeSecureRelayUrl } from "@t3tools/shared/relayUrl";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as HttpApiClient from "effect/http-api/HttpApiClient";
import * as Atom from "effect/reactivity/Atom";
import type * as AtomRegistry from "effect/reactivity/AtomRegistry";
import { type M, type Msg, msg } from "gt-i18n";

import { managedCapabilityDenial } from "../contractLabels.ts";
import { ManagedRelayUrlInvalidError } from "../relay/managedRelay.ts";
import { type ManagedRelaySession, managedRelaySessionAtom } from "../relay/managedRelayState.ts";
import { resolveUserMessagePresentation } from "../userMessage.ts";
import { createRuntimeCommand } from "./runtime.ts";

/** Room in a create request for the ids and titles beside the content. */
const ENVELOPE_BYTES = 16 * 1024;

export class SharedThreadTooLargeError extends Schema.TaggedError<SharedThreadTooLargeError>()(
  "SharedThreadTooLargeError",
  { bytes: Schema.Number, maxBytes: Schema.Number },
) {
  override get message(): string {
    return `The conversation is ${this.bytes} bytes. At most ${this.maxBytes} can be shared.`;
  }
}

// Unlike `replaceComposerContextReferences` this reaches into code blocks too: the links name
// threads and machines wherever they are.
const CONTEXT_LINK = /!?\[([^[\]\n]*)\]\(t3-context:(?:\/\/v1\/([a-z0-9-]+)\/)?[^)\s]*\)/gu;
const flattenContextLinks = (text: string) =>
  text.replaceAll(CONTEXT_LINK, (_, label: string, kind = "") => label || kind);

/** An allowlist: an item type that is new to the contract stays private until it is added here. */
function sharedItem(
  item: OrchestrationV2TurnItem,
  includeReasoning: boolean,
): CabriCodeSharedThreadItem | null {
  switch (item.type) {
    case "user_message": {
      // Prompts T3 Code wrote for itself.
      if (item.workflowScript !== undefined || item.idleCompaction !== undefined) return null;
      const { text, attribution } = resolveUserMessagePresentation({
        ...item,
        id: item.messageId,
        role: "user",
      });
      if (attribution === "guest") return { kind: "guest", text };
      const typed = attribution === null && item.createdBy === "user";
      return { kind: typed ? "user" : "agent", text };
    }
    case "assistant_message":
      return item.streaming ? null : { kind: "assistant", text: item.text };
    case "reasoning":
      return item.streaming || !includeReasoning ? null : { kind: "reasoning", text: item.text };
    case "proposed_plan":
      return item.streaming ? null : { kind: "plan", text: item.markdown };
    default:
      return null;
  }
}

const cleanLine = (text: string | null) => sanitizeSharedText(text ?? "").trim() || null;

/**
 * What a reader of the shared copy gets: the messages, plans and, if asked for, the reasoning. Tool
 * calls, commands, diffs, questions, errors, attachments and attached context never are part of it.
 */
export function buildSharedThreadContent(
  transcript: Pick<OrchestrationV2ThreadTranscript, "items">,
  options: {
    readonly includeReasoning: boolean;
    readonly repository: CabriCodeRepoKey | null;
    readonly branch: string | null;
  },
): Result.Result<CabriCodeSharedThreadContent, SharedThreadTooLargeError> {
  const items = transcript.items.flatMap(({ item }) => {
    const shared = sharedItem(item, options.includeReasoning);
    const text = shared && sanitizeSharedText(flattenContextLinks(shared.text)).trim();
    return shared && text ? [{ kind: shared.kind, text }] : [];
  });
  const content: CabriCodeSharedThreadContent = {
    version: 1,
    repository: cleanLine(options.repository),
    branch: cleanLine(options.branch),
    items,
  };
  const bytes = new TextEncoder().encode(JSON.stringify(content)).byteLength;
  const maxBytes = SHARED_THREAD_MAX_BYTES - ENVELOPE_BYTES;
  return bytes > maxBytes
    ? Result.fail(new SharedThreadTooLargeError({ bytes, maxBytes }))
    : Result.succeed(content);
}

const cleanTitle = (title: string) =>
  // Cut last, so that no secret is cut into something the patterns miss.
  (cleanLine(title) ?? "Untitled").slice(0, SHARED_THREAD_TITLE_MAX_LENGTH).toWellFormed().trim();

const makeClient = Effect.fnUntraced(function* (relayUrl: string, token: string | null) {
  const baseUrl = normalizeSecureRelayUrl(relayUrl);
  if (baseUrl === null) return yield* new ManagedRelayUrlInvalidError({ relayUrl });
  return yield* HttpApiClient.make(CabriCodeCloudApi, {
    baseUrl,
    ...(token === null
      ? {}
      : { transformClient: HttpClient.mapRequest(HttpClientRequest.bearerToken(token)) }),
  });
});

interface SharedThreadsTarget {
  readonly relayUrl: string;
  /** From `/api/auth/token`. The cloud refuses API keys and machine credentials here. */
  readonly sessionJwt: string;
  readonly orgId: CabriCodeOrgId;
}

export const createSharedThreadSnapshot = Effect.fn("sharedThreads.create")(function* (
  target: SharedThreadsTarget,
  input: CabriCodeSharedThreadCreateInput,
) {
  const client = yield* makeClient(target.relayUrl, target.sessionJwt);
  return yield* client.sharedThreads.create({
    params: { orgId: target.orgId },
    payload: {
      ...input,
      title: cleanTitle(input.title),
      projectTitle: cleanTitle(input.projectTitle),
    },
  });
});

const listSharedThreadSnapshots = Effect.fn("sharedThreads.list")(function* (
  target: SharedThreadsTarget,
  query: CabriCodeSharedThreadListQuery = {},
) {
  const client = yield* makeClient(target.relayUrl, target.sessionJwt);
  return yield* client.sharedThreads.list({ params: { orgId: target.orgId }, query });
});

const revokeSharedThreadSnapshot = Effect.fn("sharedThreads.revoke")(function* (
  target: SharedThreadsTarget,
  snapshotId: string,
) {
  const client = yield* makeClient(target.relayUrl, target.sessionJwt);
  return yield* client.sharedThreads.revoke({ params: { orgId: target.orgId, snapshotId } });
});

export const fetchSharedThreadSnapshot = Effect.fn("sharedThreads.read")(function* (input: {
  readonly relayUrl: string;
  readonly snapshotId: string;
  /** A session JWT, or the `cabshare_` secret of the link. */
  readonly credential: string | null;
}) {
  const client = yield* makeClient(input.relayUrl, input.credential);
  return yield* client.sharedThreadReader.read({
    params: { snapshotId: input.snapshotId },
    headers: {},
  });
});

const signedInTarget = Effect.fnUntraced(function* (
  relayUrl: string,
  session: ManagedRelaySession | null,
) {
  const token = session && (yield* session.readClerkToken());
  if (!token) return yield* new CabriCodeAuthError({ detail: "Sign in to CabriCode Cloud." });
  return { relayUrl, sessionJwt: token };
});

/** What the signed-in user can share with, what is shared there, and the ways to change it. */
export function createSharedThreadAtoms<R, E>(
  runtime: Atom.AtomRuntime<HttpClient.HttpClient | R, E>,
  options: { readonly label: string; readonly relayUrl: () => string },
) {
  const { label, relayUrl } = options;

  const loadOrganizations = Effect.fn("sharedThreads.organizations")(function* (
    session: ManagedRelaySession | null,
  ) {
    const target = yield* signedInTarget(relayUrl(), session);
    const client = yield* makeClient(target.relayUrl, target.sessionJwt);
    return (yield* client.orgs.list()).orgs;
  });
  const organizationsAtom = runtime
    .atom((get) => loadOrganizations(get(managedRelaySessionAtom)))
    .pipe(Atom.withLabel(`${label}:sharing-organizations`));

  /** Newest first. Writing to it loads the next page. */
  const snapshotsAtom = Atom.family((orgId: CabriCodeOrgId) =>
    runtime
      .pull((get) => {
        const session = get(managedRelaySessionAtom);
        return Stream.paginate(undefined as string | undefined, (cursor) =>
          signedInTarget(relayUrl(), session).pipe(
            Effect.flatMap((target) =>
              listSharedThreadSnapshots(
                { ...target, orgId },
                { limit: 50, ...(cursor ? { cursor } : {}) },
              ),
            ),
            Effect.map((page) => [page.items, Option.fromNullishOr(page.nextCursor)] as const),
          ),
        );
      })
      .pipe(Atom.withLabel(`${label}:shared-snapshots:${orgId}`)),
  );

  const targetFrom = (registry: AtomRegistry.AtomRegistry, orgId: CabriCodeOrgId) =>
    signedInTarget(relayUrl(), registry.get(managedRelaySessionAtom)).pipe(
      Effect.map((target) => ({ ...target, orgId })),
    );

  const publish = createRuntimeCommand(runtime, {
    label: `${label}:publish-shared-thread`,
    execute: (
      input: {
        readonly orgId: CabriCodeOrgId;
        readonly snapshot: CabriCodeSharedThreadCreateInput;
      },
      registry,
    ) =>
      targetFrom(registry, input.orgId).pipe(
        Effect.flatMap((target) => createSharedThreadSnapshot(target, input.snapshot)),
        Effect.tap(() => Effect.sync(() => registry.refresh(snapshotsAtom(input.orgId)))),
      ),
  });

  const revoke = createRuntimeCommand(runtime, {
    label: `${label}:revoke-shared-thread`,
    execute: (input: { readonly orgId: CabriCodeOrgId; readonly snapshotId: string }, registry) =>
      targetFrom(registry, input.orgId).pipe(
        Effect.flatMap((target) => revokeSharedThreadSnapshot(target, input.snapshotId)),
        Effect.tap(() => Effect.sync(() => registry.refresh(snapshotsAtom(input.orgId)))),
      ),
  });

  return { loadOrganizations, organizationsAtom, snapshotsAtom, publish, revoke };
}

/** Reading the thread is enough: a copy never touches the machine again. */
export const createCanShareSnapshotAtom = (input: {
  readonly label: string;
  readonly relayUrl: () => string;
  readonly serverConfigsAtom: Atom.Atom<
    ReadonlyMap<EnvironmentId, Pick<ServerConfig, "managedPolicy">>
  >;
  readonly sessionStateValueAtom: (
    environmentId: EnvironmentId,
  ) => Atom.Atom<AuthSessionState | null>;
}) =>
  Atom.family((environmentId: EnvironmentId | null) =>
    Atom.make((get) => {
      if (
        environmentId === null ||
        input.relayUrl() === "" ||
        get(managedRelaySessionAtom) === null
      ) {
        return false;
      }
      const config = get(input.serverConfigsAtom).get(environmentId);
      const session = get(input.sessionStateValueAtom(environmentId));
      return (
        config !== undefined &&
        session !== null &&
        sessionGrantsScope(session, AuthOrchestrationReadScope) &&
        managedCapabilityDenial(config.managedPolicy, "connect") === undefined
      );
    }).pipe(Atom.withLabel(`${input.label}:can-share-snapshot:${environmentId}`)),
  );

export const SHARED_VISIBILITY_LABELS: Record<CabriCodeSharedThreadVisibility, string> = {
  org: msg("Organization members"),
  link: msg("Anyone with the link"),
};

export const SHARED_ITEM_LABELS: Record<CabriCodeSharedThreadItem["kind"], string | Msg> = {
  user: msg({ context: "author of a message in a shared conversation" })`User`,
  guest: msg({ context: "author of a message in a shared conversation" })`Guest`,
  agent: msg({ context: "author of a message in a shared conversation" })`Automated prompt`,
  assistant: msg({ context: "author of a message in a shared conversation" })`Assistant`,
  reasoning: msg({ context: "part of a shared conversation" })`Reasoning`,
  plan: msg({ context: "part of a shared conversation" })`Plan`,
};

export function sharedThreadErrorMessage(error: unknown, m: M): string {
  const tag = typeof error === "object" && error !== null && "_tag" in error ? error._tag : null;
  switch (tag) {
    case "CabriCodeAuthError":
      return m(msg("Sign in to CabriCode Cloud again, then try again."));
    case "CabriCodeForbiddenError":
    case "CabriCodeNotFoundError":
    case "CabriCodeConflictError":
    case "CabriCodeValidationError":
      return (error as Error).message;
    default:
      return m(msg("Could not reach the server. Check your connection, then try again."));
  }
}
