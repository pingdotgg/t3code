/**
 * Publishing a copy of a conversation to the CabriCode cloud. Everything leaves the machine through
 * the allowlist and the cleaning here, so nothing else may build a create request.
 */
import {
  CabriCodeCloudApi,
  type CabriCodeOrgId,
  type CabriCodeRepoKey,
  type CabriCodeSharedThreadContent,
  type CabriCodeSharedThreadCreateInput,
  type CabriCodeSharedThreadItem,
  type CabriCodeSharedThreadListQuery,
  SHARED_THREAD_MAX_BYTES,
  SHARED_THREAD_TITLE_MAX_LENGTH,
} from "@t3tools/contracts/cabricodeCloud";
import type {
  OrchestrationV2ThreadTranscript,
  OrchestrationV2TurnItem,
} from "@t3tools/contracts/orchestrationV2";
import { sanitizeSharedText } from "@t3tools/shared/cabricodeSharedText";
import { normalizeSecureRelayUrl } from "@t3tools/shared/relayUrl";
import * as Effect from "effect/Effect";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as HttpApiClient from "effect/http-api/HttpApiClient";

import { ManagedRelayUrlInvalidError } from "../relay/managedRelay.ts";
import { resolveUserMessagePresentation } from "../userMessage.ts";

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

export const listSharedThreadSnapshots = Effect.fn("sharedThreads.list")(function* (
  target: SharedThreadsTarget,
  query: CabriCodeSharedThreadListQuery = {},
) {
  const client = yield* makeClient(target.relayUrl, target.sessionJwt);
  return yield* client.sharedThreads.list({ params: { orgId: target.orgId }, query });
});

export const revokeSharedThreadSnapshot = Effect.fn("sharedThreads.revoke")(function* (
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
