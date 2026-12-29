import {
  PipelineKnowledgeInvalid,
  type PipelineBacklink,
  type PipelineGraph,
  type PipelineReferenceCandidate,
  type PipelineReferenceKind,
  type PipelineReferenceSearch,
  type PipelineResolvedReference,
} from "@t3tools/contracts/pipelineKnowledge";
import { crystalBody } from "@t3tools/shared/crystalChecklist";
import {
  formatFileUri,
  formatMessageUri,
  formatReferenceUri,
  fuzzyScore,
  parsePickerQuery,
  parseReferenceUri,
  rankReferenceCandidates,
} from "@t3tools/shared/pipelineReferences";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import type * as SqlError from "effect/sql/SqlError";

import { BwsMetadata } from "./bwsMetadata.ts";
import * as WorkspaceEntries from "../../workspace/WorkspaceEntries.ts";
import * as WorkspaceFileSystem from "../../workspace/WorkspaceFileSystem.ts";
import { stripSecretNotes } from "../crystal/model.ts";
import { crystalColumns, decodeBundleAnchors, decodeCrystal } from "../crystal/rows.ts";
import { getKnowledgeMessage, messageRows, type KnowledgeMessage } from "../messages.ts";
import * as Links from "./links.ts";
import * as Scratch from "./scratch.ts";

export interface ReferenceScope {
  readonly threadId?: string;
  readonly projectId?: string;
  readonly canReadBws?: boolean;
  readonly canReadFiles?: boolean;
}
type Failure = SqlError.SqlError | PipelineKnowledgeInvalid;
type Reference = NonNullable<ReturnType<typeof parseReferenceUri>>;
type Candidate = Omit<PipelineReferenceCandidate, "score" | "backlinkCount"> & {
  readonly terms?: string;
};

export class ReferenceRegistry extends Context.Service<
  ReferenceRegistry,
  {
    readonly resolve: (
      uri: string,
      full: boolean,
      scope: ReferenceScope,
    ) => Effect.Effect<PipelineResolvedReference, Failure>;
    readonly search: (
      input: typeof PipelineReferenceSearch.Type,
      scope: ReferenceScope,
    ) => Effect.Effect<readonly PipelineReferenceCandidate[], Failure>;
    readonly backlinks: (uri: string) => Effect.Effect<(typeof PipelineBacklink.Type)[], Failure>;
    readonly graph: (
      uri: string,
      depth: 1 | 2,
      scope: ReferenceScope,
    ) => Effect.Effect<typeof PipelineGraph.Type, Failure>;
  }
>()("t3/pipeline/references/registry/ReferenceRegistry") {}

const squashText = (text: string) => text.replace(/\s+/g, " ").trim().slice(0, 600);
const safeSegment = (segment: string) =>
  segment !== "." &&
  segment !== ".." &&
  !segment.includes("/") &&
  !segment.includes("\\") &&
  !/^(?:\.env(?:\.|$)|\.git$|\.ssh$|\.aws$|credentials(?:\.|$)|secrets(?:\.|$))/i.test(segment);
const positiveReview = /^([^/]+)\/([^#]+)#([1-9][0-9]*)$/;
const localReview = /^local:([^/]+)\/(.+)$/;
const extractFullLimit = 24_000;
const encodeStrings = Schema.encodeSync(Schema.fromJsonString(Schema.Array(Schema.String)));

interface ThreadRow {
  readonly id: string;
  readonly title: string;
  readonly updatedAt: string;
  readonly projectId: string;
  readonly branch: string | null;
  readonly worktree: string | null;
}

const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const path = yield* Path.Path;
  const links = yield* Links.ReferenceLinks;
  const scratch = yield* Scratch.ScratchReferences;
  const bws = yield* BwsMetadata;
  const workspaces = yield* WorkspaceEntries.WorkspaceEntries;
  const files = yield* WorkspaceFileSystem.WorkspaceFileSystem;
  const bwsCatalog = yield* Effect.cachedWithTTL(
    bws.list({}).pipe(Effect.timeoutOption("2 seconds")),
    "15 seconds",
  );
  const threadColumns = sql`
    thread_id AS id, title, updated_at AS updatedAt, project_id AS projectId,
    json_extract(payload_json, '$.branch') AS branch, json_extract(payload_json, '$.worktreePath') AS worktree
  `;

  const threadById = (id: string) => sql<ThreadRow>`
    SELECT ${threadColumns} FROM orchestration_v2_projection_threads WHERE thread_id = ${id} AND deleted_at IS NULL
  `;

  const workspace = Effect.fn("ReferenceRegistry.workspace")(function* (workspaceId: string) {
    const split = workspaceId.indexOf("@");
    const projectId = split < 0 ? workspaceId : workspaceId.slice(0, split);
    const [project] = yield* sql<{ root: string }>`
      SELECT workspace_root AS root FROM projection_projects WHERE project_id = ${projectId} AND deleted_at IS NULL
    `;
    if (!project) return null;
    if (split < 0) return project.root;
    const [thread] = yield* threadById(workspaceId.slice(split + 1));
    return thread?.projectId === projectId ? thread.worktree : null;
  });

  const reviews = (query: string) => sql<{
    host: string;
    repository: string;
    number: number;
    body: string;
  }>`
    SELECT host, repository, number, guide_json AS body FROM pull_request_review_guides
    ORDER BY instr(lower(repository), lower(${query})) > 0 DESC, number DESC LIMIT 150
  `;

  const localBranches = (query: string) => sql<ThreadRow>`
    SELECT ${threadColumns} FROM orchestration_v2_projection_threads
    WHERE deleted_at IS NULL AND json_extract(payload_json, '$.branch') IS NOT NULL
    ORDER BY instr(lower(json_extract(payload_json, '$.branch')), lower(${query})) > 0 DESC, updated_at DESC LIMIT 150
  `;

  const searchFiles = Effect.fn("ReferenceRegistry.searchFiles")(function* (
    scope: ReferenceScope,
    query: string,
  ) {
    if (!scope.canReadFiles) return [];
    const [thread] = scope.threadId ? yield* threadById(scope.threadId) : [];
    const projectId = thread?.projectId ?? scope.projectId;
    if (!projectId) return [];
    const workspaceId = thread?.worktree ? `${projectId}@${thread.id}` : projectId;
    const cwd = yield* workspace(workspaceId);
    if (!cwd) return [];
    const result = yield* workspaces.search({ cwd, query, limit: 40, kind: "file" }).pipe(
      Effect.timeoutOption("2 seconds"),
      Effect.orElseSucceed(() => Option.none()),
    );
    if (result._tag === "None") return [];
    return result.value.entries
      .filter((entry) => entry.path.split("/").every(safeSegment))
      .map((entry) => ({
        uri: formatFileUri(workspaceId, entry.path),
        kind: "file" as const,
        title: path.basename(entry.path),
        subtitle: entry.path,
        updatedAt: "",
      }));
  });

  const candidates = Effect.fn("ReferenceRegistry.candidates")(function* (
    kind: PipelineReferenceKind,
    query: string,
    scope: ReferenceScope,
    narrowed: boolean,
  ): Effect.fn.Return<readonly Candidate[], SqlError.SqlError> {
    switch (kind) {
      case "crystal": {
        const rows = yield* sql`
          SELECT ${crystalColumns(sql)} FROM pipeline_crystals WHERE stage = 'formal'
          ORDER BY instr(lower(name), lower(${query})) > 0 DESC, updated_at DESC LIMIT 200
        `;
        return rows.map(decodeCrystal).map((crystal) => ({
          uri: formatReferenceUri(kind, crystal.id),
          kind,
          title: crystal.name,
          terms: crystalBody(crystal),
          updatedAt: crystal.updatedAt,
        }));
      }
      case "thread": {
        const rows = yield* sql<ThreadRow>`
          SELECT ${threadColumns} FROM orchestration_v2_projection_threads WHERE deleted_at IS NULL
          ORDER BY instr(lower(title), lower(${query})) > 0 DESC, updated_at DESC LIMIT 250
        `;
        return rows.map((thread) => ({
          uri: formatReferenceUri(kind, thread.id),
          kind,
          title: thread.title,
          updatedAt: thread.updatedAt,
        }));
      }
      case "message": {
        if (!scope.threadId || (!narrowed && !query)) return [];
        const rows = yield* sql<KnowledgeMessage>`
          ${messageRows(sql)} AND m.thread_id = ${scope.threadId}
          ORDER BY instr(lower(text), lower(${query})) > 0 DESC, m.created_at DESC LIMIT 100
        `;
        return rows.map((message) => {
          const text = stripSecretNotes(message.text);
          return {
            uri: formatMessageUri(message.threadId, message.id),
            kind,
            title: squashText(text).slice(0, 90),
            terms: text.slice(0, 1600),
            updatedAt: message.createdAt,
          };
        });
      }
      case "snippet": {
        const rows = yield* sql<{ id: string; title: string; text: string; updatedAt: string }>`
          SELECT id, title, substr(text, 1, 3000) AS text, updated_at AS updatedAt FROM pipeline_snippets
          ORDER BY instr(lower(title), lower(${query})) > 0 DESC, instr(lower(text), lower(${query})) > 0 DESC,
                   updated_at DESC LIMIT 250
        `;
        return rows.map(({ id, title, text, updatedAt }) => ({
          uri: formatReferenceUri(kind, id),
          kind,
          title,
          terms: text,
          updatedAt,
        }));
      }
      case "bundle": {
        const rows = yield* sql<{ id: string; name: string | null; createdAt: string }>`
          SELECT id, name, created_at AS createdAt FROM pipeline_crystal_bundles ORDER BY created_at DESC LIMIT 100
        `;
        return rows.map(({ id, name, createdAt }) => ({
          uri: formatReferenceUri(kind, id),
          kind,
          title: name ?? id,
          updatedAt: createdAt,
        }));
      }
      case "scratch": {
        const rows = yield* scratch.list(scope.threadId);
        return rows.map((item) => ({
          uri: item.uri,
          kind,
          title: item.label,
          terms: item.content.slice(0, 1500),
          updatedAt: item.createdAt,
        }));
      }
      case "file":
        return narrowed ? yield* searchFiles(scope, query) : [];
      case "bws": {
        if (!scope.canReadBws) return [];
        const cached = yield* bwsCatalog;
        const keys = cached._tag === "Some" ? cached.value.keys : [];
        const filtered = keys.filter((item) => fuzzyScore(query, item.key, item.note) > 0);
        const live =
          narrowed && query && filtered.length === 0
            ? yield* bws.list({ q: query }).pipe(Effect.timeoutOption("2 seconds"))
            : undefined;
        const metadata = live?._tag === "Some" ? live.value.keys : filtered;
        return metadata.map((item) => ({
          uri: formatReferenceUri(kind, item.key),
          kind,
          title: item.key,
          subtitle: item.note,
          updatedAt: "",
        }));
      }
      case "review": {
        const [pullRequests, branches] = yield* Effect.all([reviews(query), localBranches(query)]);
        return [
          ...pullRequests.map(({ host, repository, number }) => {
            const id = `${host}/${repository}#${number}`;
            return {
              uri: formatReferenceUri(kind, id),
              kind,
              title: `${repository} #${number}`,
              subtitle: host,
              updatedAt: "",
            };
          }),
          ...branches.flatMap((thread) =>
            thread.branch
              ? [
                  {
                    uri: formatReferenceUri(kind, `local:${thread.projectId}/${thread.branch}`),
                    kind,
                    title: thread.branch,
                    subtitle: thread.title,
                    updatedAt: thread.updatedAt,
                  },
                ]
              : [],
          ),
        ];
      }
      case "feishu": {
        const rows = yield* sql<{
          id: string;
          text: string;
          reply: string | null;
          updatedAt: string;
        }>`
          SELECT id, text, reply_text AS reply, updated_at AS updatedAt FROM pipeline_feishu_tickets
          ORDER BY (
            instr(lower(text), lower(${query})) > 0 OR instr(lower(id), lower(${query})) > 0
          ) DESC, updated_at DESC LIMIT 150
        `;
        return rows.map(({ id, text, reply, updatedAt }) => ({
          uri: formatReferenceUri(kind, id),
          kind,
          title: squashText(text).slice(0, 90) || `Feishu #${id}`,
          subtitle: id,
          terms: text + " " + (reply ?? ""),
          updatedAt,
        }));
      }
    }
  });

  const search = Effect.fn("ReferenceRegistry.search")(function* (
    input: typeof PipelineReferenceSearch.Type,
    scope: ReferenceScope,
  ) {
    const direct = parseReferenceUri(input.q);
    if (direct) {
      const card = yield* resolve(direct.uri, false, scope);
      if (
        (card.kind === "bws" && !scope.canReadBws) ||
        (card.kind === "file" && !scope.canReadFiles)
      )
        return [];
      return [
        {
          uri: card.uri,
          title: card.title,
          kind: card.kind,
          score: 100,
          updatedAt: "",
          backlinkCount: (yield* links.counts([card.uri])).get(card.uri) ?? 0,
        },
      ];
    }
    const { kind, query: raw } = parsePickerQuery(input.q ?? "");
    const query = raw.trim();
    const scoped: ReferenceScope = {
      ...scope,
      ...(input.threadId ? { threadId: input.threadId } : {}),
      ...(input.projectId ? { projectId: input.projectId } : {}),
    };
    const kinds: readonly PipelineReferenceKind[] = kind
      ? [kind]
      : ["scratch", "crystal", "snippet", "thread", "message", "bundle", "bws", "review", "feishu"];
    const results = (yield* Effect.forEach(
      kinds,
      (item) => candidates(item, query, scoped, kind !== null),
      { concurrency: 4 },
    )).flat();
    const bestByUri = new Map<string, Omit<PipelineReferenceCandidate, "backlinkCount">>();
    for (const { terms, ...candidate } of results) {
      const score = fuzzyScore(query, candidate.title, candidate.subtitle, terms);
      if (score > 0 && !bestByUri.has(candidate.uri))
        bestByUri.set(candidate.uri, { ...candidate, score });
    }
    const counts = yield* links.counts([...bestByUri.keys()]);
    return rankReferenceCandidates(
      [...bestByUri.values()].map((row) => ({ ...row, backlinkCount: counts.get(row.uri) ?? 0 })),
      kind === null ? 24 : 40,
    );
  });

  const resolveDetails = Effect.fn("ReferenceRegistry.resolveDetails")(function* (
    ref: Reference,
    full: boolean,
    scope: ReferenceScope,
  ): Effect.fn.Return<
    Omit<PipelineResolvedReference, "uri" | "kind" | "exists"> | null,
    SqlError.SqlError
  > {
    switch (ref.kind) {
      case "crystal": {
        const [row] =
          yield* sql`SELECT ${crystalColumns(sql)} FROM pipeline_crystals WHERE id = ${ref.id} AND stage = 'formal'`;
        if (!row) return null;
        const crystal = decodeCrystal(row);
        const body = crystalBody(crystal);
        return {
          title: crystal.name,
          summary: squashText(body),
          ...(full ? { body: body.slice(0, extractFullLimit) } : {}),
        };
      }
      case "message": {
        const [threadId = "", messageId = ""] = ref.segments;
        const message = yield* getKnowledgeMessage(sql, threadId, messageId);
        if (!message) return null;
        const text = stripSecretNotes(message.text);
        const [thread] = yield* threadById(threadId);
        return {
          title: thread?.title ? `${thread.title} · ${message.role}` : message.role,
          summary: squashText(text),
          threadId,
          messageId,
          ...(full ? { body: text.slice(0, extractFullLimit) } : {}),
        };
      }
      case "thread": {
        const [thread] = yield* threadById(ref.id);
        if (!thread) return null;
        const messages = yield* sql<KnowledgeMessage>`
          ${messageRows(sql)} AND m.thread_id = ${ref.id}
          ORDER BY m.created_at DESC, m.message_id DESC LIMIT ${full ? 100 : 1}
        `;
        const summary = squashText(stripSecretNotes(messages[0]?.text ?? ""));
        const body = full
          ? messages
              .toReversed()
              .map((message) => `${message.role}: ${stripSecretNotes(message.text).slice(0, 8000)}`)
              .join("\n\n")
              .slice(-extractFullLimit)
          : undefined;
        return {
          title: thread.title,
          summary,
          threadId: ref.id,
          ...(body === undefined ? {} : { body }),
        };
      }
      case "snippet": {
        const [row] = yield* sql<{
          title: string;
          text: string;
          threadId: string | null;
          messageId: string | null;
        }>`
          SELECT title, text, thread_id AS threadId, message_id AS messageId FROM pipeline_snippets WHERE id = ${ref.id}
        `;
        if (!row) return null;
        return {
          title: row.title,
          summary: squashText(row.text),
          ...(row.threadId === null ? {} : { threadId: row.threadId }),
          ...(row.messageId ? { messageId: row.messageId } : {}),
          ...(full ? { body: row.text } : {}),
        };
      }
      case "bundle": {
        const [row] = yield* sql<{ title: string | null; anchors: string; threadId: string }>`
          SELECT name AS title, anchor_ids AS anchors, thread_id AS threadId FROM pipeline_crystal_bundles WHERE id = ${ref.id}
        `;
        if (!row) return null;
        const anchors = decodeBundleAnchors(row.anchors).map((id) =>
          formatMessageUri(row.threadId, id),
        );
        return {
          title: row.title ?? ref.id,
          summary: `${anchors.length} referenced turns`,
          threadId: row.threadId,
          ...(full ? { body: anchors.join("\n") } : {}),
        };
      }
      case "scratch": {
        const item = yield* scratch.get(ref.id);
        if (!item || (item.status === "expired" && !item.promotedUri && !item.isCited)) return null;
        const content = [item.content, item.sourceUri].filter(Boolean).join("\n");
        return {
          title: item.label,
          summary: squashText(content),
          ...(item.threadId ? { threadId: item.threadId } : {}),
          ...(full ? { body: content } : {}),
        };
      }
      case "bws": {
        if (!scope.canReadBws) return { title: ref.id, summary: "" };
        const catalog = yield* bwsCatalog;
        let metadata =
          catalog._tag === "Some"
            ? catalog.value.keys.find((key) => key.key === ref.id)
            : undefined;
        if (!metadata) {
          const result = yield* bws.list({ q: ref.id }).pipe(Effect.timeoutOption("2 seconds"));
          metadata =
            result._tag === "Some"
              ? result.value.keys.find((key) => key.key === ref.id)
              : undefined;
        }
        return { title: ref.id, summary: squashText(metadata?.note ?? "") };
      }
      case "file": {
        if (!scope.canReadFiles) return null;
        const [workspaceId = "", ...segments] = ref.segments;
        if (!segments.every(safeSegment)) return null;
        const root = yield* workspace(workspaceId);
        if (!root) return null;
        const absolute = path.join(root, ...segments);
        const { entries } = yield* files.getMetadata({ paths: [absolute] });
        if (!entries[0]) return null;
        return {
          title: segments.at(-1) ?? workspaceId,
          summary: `${entries[0].kind}: ${absolute}`,
        };
      }
      case "review": {
        const pullRequest = positiveReview.exec(ref.id);
        if (pullRequest) {
          const [row] = yield* sql<{ body: string }>`
            SELECT guide_json AS body FROM pull_request_review_guides
            WHERE host = ${pullRequest[1]} AND repository = ${pullRequest[2]} AND number = ${Number(pullRequest[3])}
          `;
          if (row)
            return {
              title: `${pullRequest[2]} #${pullRequest[3]}`,
              summary: "Saved pull request review guide",
              ...(full ? { body: row.body.slice(0, extractFullLimit) } : {}),
            };
        }
        const local = localReview.exec(ref.id);
        if (!local) return null;
        const [thread] = yield* sql<ThreadRow>`
          SELECT ${threadColumns} FROM orchestration_v2_projection_threads WHERE project_id = ${local[1]}
            AND deleted_at IS NULL AND json_extract(payload_json, '$.branch') = ${local[2]} ORDER BY updated_at DESC LIMIT 1
        `;
        return thread?.branch
          ? {
              title: thread.branch,
              threadId: thread.id,
              summary: `Local branch in ${thread.title}`,
            }
          : null;
      }
      case "feishu": {
        const [ticket] = yield* sql<{
          text: string;
          reply: string | null;
          threadId: string | null;
          attachments: string;
        }>`
          SELECT text, reply_text AS reply, spawned_thread_id AS threadId, attachments_json AS attachments
          FROM pipeline_feishu_tickets WHERE id = ${ref.id}
        `;
        if (!ticket) return null;
        return {
          title: squashText(ticket.text).slice(0, 90) || `Feishu #${ref.id}`,
          summary: squashText(ticket.text || ticket.reply || "Feishu image ticket"),
          ...(ticket.threadId === null ? {} : { threadId: ticket.threadId }),
          ...(full
            ? {
                body: [
                  ticket.text,
                  ticket.reply,
                  ticket.attachments !== "[]" ? ticket.attachments : null,
                ]
                  .filter(Boolean)
                  .join("\n\n")
                  .slice(0, extractFullLimit),
              }
            : {}),
        };
      }
    }
  });

  const resolve = Effect.fn("ReferenceRegistry.resolve")(function* (
    uri: string,
    full: boolean,
    scope: ReferenceScope,
  ) {
    const ref = parseReferenceUri(uri);
    if (!ref) return yield* new PipelineKnowledgeInvalid({ code: "invalid_uri" });
    const details = yield* resolveDetails(ref, full, scope);
    return {
      uri: ref.uri,
      kind: ref.kind,
      exists: details !== null,
      ...(details ?? {
        title: ref.id,
        summary:
          ref.kind === "scratch"
            ? "Temporary reference expired or missing"
            : "Reference unavailable",
      }),
    };
  });

  const backlinks = Effect.fn("ReferenceRegistry.backlinks")(function* (uri: string) {
    const ref = parseReferenceUri(uri);
    if (!ref) return yield* new PipelineKnowledgeInvalid({ code: "invalid_uri" });
    return [...(yield* links.backlinks(ref.uri))];
  });

  const resolveBatch = Effect.fn("ReferenceRegistry.resolveBatch")(function* (
    uris: ReadonlySet<string>,
    scope: ReferenceScope,
  ) {
    const parsed: { readonly uri: string; readonly ref: Reference }[] = [];
    const crystalIds: string[] = [];
    const snippetIds: string[] = [];
    const threadIds = new Set<string>();
    const messagePairs: {
      readonly uri: string;
      readonly threadId: string;
      readonly messageId: string;
    }[] = [];
    const bundleIds: string[] = [];
    const feishuIds: string[] = [];
    const fallbackUris: string[] = [];

    for (const uri of uris) {
      const ref = parseReferenceUri(uri);
      if (!ref) return yield* new PipelineKnowledgeInvalid({ code: "invalid_uri" });
      parsed.push({ uri, ref });
      switch (ref.kind) {
        case "crystal":
          crystalIds.push(ref.id);
          break;
        case "snippet":
          snippetIds.push(ref.id);
          break;
        case "thread":
          threadIds.add(ref.id);
          break;
        case "message": {
          const [threadId = "", messageId = ""] = ref.segments;
          threadIds.add(threadId);
          messagePairs.push({ uri, threadId, messageId });
          break;
        }
        case "bundle":
          bundleIds.push(ref.id);
          break;
        case "feishu":
          feishuIds.push(ref.id);
          break;
        default:
          fallbackUris.push(uri);
          break;
      }
    }

    const detailsByUri = new Map<
      string,
      Omit<PipelineResolvedReference, "uri" | "kind" | "exists"> | null
    >();

    const [
      crystalRows,
      snippetRows,
      threadRows,
      latestThreadMsgRows,
      messageBatchRows,
      bundleRows,
      feishuRows,
      fallbackResolved,
    ] = yield* Effect.all([
      crystalIds.length > 0
        ? sql`
            SELECT ${crystalColumns(sql)} FROM pipeline_crystals
            WHERE stage = 'formal' AND id IN (SELECT value FROM json_each(${encodeStrings(crystalIds)}))
          `
        : Effect.succeed([]),
      snippetIds.length > 0
        ? sql<{
            id: string;
            title: string;
            text: string;
            threadId: string | null;
            messageId: string | null;
          }>`
            SELECT id, title, text, thread_id AS threadId, message_id AS messageId
            FROM pipeline_snippets WHERE id IN (SELECT value FROM json_each(${encodeStrings(snippetIds)}))
          `
        : Effect.succeed([]),
      threadIds.size > 0
        ? sql<ThreadRow>`
            SELECT ${threadColumns} FROM orchestration_v2_projection_threads
            WHERE deleted_at IS NULL AND thread_id IN (SELECT value FROM json_each(${encodeStrings([...threadIds])}))
          `
        : Effect.succeed([]),
      threadIds.size > 0
        ? sql<KnowledgeMessage>`
            WITH ranked AS (
              SELECT m.message_id AS id, m.thread_id AS threadId, m.role, m.created_at AS createdAt,
                     coalesce(json_extract(m.payload_json, '$.text'), '') AS text,
                     row_number() OVER (PARTITION BY m.thread_id ORDER BY m.created_at DESC, m.message_id DESC) AS rn
              FROM orchestration_v2_projection_messages m
              JOIN orchestration_v2_projection_threads t USING (thread_id)
              WHERE t.deleted_at IS NULL AND m.role IN ('user', 'assistant') AND m.streaming = 0
                AND m.thread_id IN (SELECT value FROM json_each(${encodeStrings([...threadIds])}))
            )
            SELECT id, threadId, role, createdAt, text FROM ranked WHERE rn = 1
          `
        : Effect.succeed([]),
      messagePairs.length > 0
        ? sql<KnowledgeMessage>`
            ${messageRows(sql)}
            AND m.message_id IN (SELECT value FROM json_each(${encodeStrings([...new Set(messagePairs.map((pair) => pair.messageId))])}))
          `
        : Effect.succeed([]),
      bundleIds.length > 0
        ? sql<{ id: string; title: string | null; anchors: string; threadId: string }>`
            SELECT id, name AS title, anchor_ids AS anchors, thread_id AS threadId
            FROM pipeline_crystal_bundles WHERE id IN (SELECT value FROM json_each(${encodeStrings(bundleIds)}))
          `
        : Effect.succeed([]),
      feishuIds.length > 0
        ? sql<{
            id: string;
            text: string;
            reply: string | null;
            threadId: string | null;
          }>`
            SELECT id, text, reply_text AS reply, spawned_thread_id AS threadId
            FROM pipeline_feishu_tickets WHERE id IN (SELECT value FROM json_each(${encodeStrings(feishuIds)}))
          `
        : Effect.succeed([]),
      fallbackUris.length > 0
        ? Effect.forEach(fallbackUris, (uri) => resolve(uri, false, scope), { concurrency: 4 })
        : Effect.succeed([]),
    ]);

    const crystalMap = new Map(crystalRows.map(decodeCrystal).map((row) => [row.id, row] as const));
    const snippetMap = new Map(snippetRows.map((row) => [row.id, row] as const));
    const threadMap = new Map(threadRows.map((row) => [row.id, row] as const));
    const latestThreadMsgMap = new Map(
      latestThreadMsgRows.map((row) => [row.threadId, row] as const),
    );
    const messageMap = new Map(
      messageBatchRows.map((row) => [`${row.threadId}\0${row.id}`, row] as const),
    );
    const bundleMap = new Map(bundleRows.map((row) => [row.id, row] as const));
    const feishuMap = new Map(feishuRows.map((row) => [row.id, row] as const));
    const fallbackMap = new Map(fallbackResolved.map((node) => [node.uri, node] as const));

    return parsed.map(({ uri, ref }): PipelineResolvedReference => {
      const fb = fallbackMap.get(ref.uri);
      if (fb) return fb;
      let details: Omit<PipelineResolvedReference, "uri" | "kind" | "exists"> | null = null;
      switch (ref.kind) {
        case "crystal": {
          const crystal = crystalMap.get(ref.id);
          if (crystal) details = { title: crystal.name, summary: squashText(crystalBody(crystal)) };
          break;
        }
        case "snippet": {
          const row = snippetMap.get(ref.id);
          if (row) {
            details = {
              title: row.title,
              summary: squashText(row.text),
              ...(row.threadId === null ? {} : { threadId: row.threadId }),
              ...(row.messageId ? { messageId: row.messageId } : {}),
            };
          }
          break;
        }
        case "thread": {
          const thread = threadMap.get(ref.id);
          if (thread) {
            const latest = latestThreadMsgMap.get(ref.id);
            details = {
              title: thread.title,
              summary: squashText(stripSecretNotes(latest?.text ?? "")),
              threadId: ref.id,
            };
          }
          break;
        }
        case "message": {
          const [threadId = "", messageId = ""] = ref.segments;
          const message = messageMap.get(`${threadId}\0${messageId}`);
          if (message) {
            const thread = threadMap.get(threadId);
            details = {
              title: thread?.title ? `${thread.title} · ${message.role}` : message.role,
              summary: squashText(stripSecretNotes(message.text)),
              threadId,
              messageId,
            };
          }
          break;
        }
        case "bundle": {
          const row = bundleMap.get(ref.id);
          if (row) {
            const anchors = decodeBundleAnchors(row.anchors);
            details = {
              title: row.title ?? ref.id,
              summary: `${anchors.length} referenced turns`,
              threadId: row.threadId,
            };
          }
          break;
        }
        case "feishu": {
          const ticket = feishuMap.get(ref.id);
          if (ticket) {
            details = {
              title: squashText(ticket.text).slice(0, 90) || `Feishu #${ref.id}`,
              summary: squashText(ticket.text || ticket.reply || "Feishu image ticket"),
              ...(ticket.threadId === null ? {} : { threadId: ticket.threadId }),
            };
          }
          break;
        }
        default:
          details = detailsByUri.get(uri) ?? null;
          break;
      }
      return {
        uri: ref.uri,
        kind: ref.kind,
        exists: details !== null,
        ...(details ?? {
          title: ref.id,
          summary:
            ref.kind === "scratch"
              ? "Temporary reference expired or missing"
              : "Reference unavailable",
        }),
      };
    });
  });

  const graph = Effect.fn("ReferenceRegistry.graph")(function* (
    uri: string,
    depth: 1 | 2,
    scope: ReferenceScope,
  ) {
    const ref = parseReferenceUri(uri);
    if (!ref) return yield* new PipelineKnowledgeInvalid({ code: "invalid_uri" });
    const uris = new Set([ref.uri]);
    const edges = new Map<string, (typeof PipelineGraph.Type.edges)[number]>();
    const [backlinks, outlinks] = yield* Effect.all([
      links.backlinks(ref.uri),
      links.outlinks(ref.uri),
    ]);
    let frontier = [ref.uri];
    for (let level = 0; level < depth && frontier.length > 0; level++) {
      const next: string[] = [];
      const batchTargets = frontier.filter((node) => node !== ref.uri);
      const batchNeighbors =
        batchTargets.length > 0 ? yield* links.neighborsBatch(batchTargets, 20) : null;
      for (const node of frontier) {
        const pair =
          node === ref.uri
            ? { incoming: backlinks, outgoing: outlinks }
            : (batchNeighbors?.get(node) ?? { incoming: [], outgoing: [] });
        for (const edge of [...pair.incoming, ...pair.outgoing]) {
          const other = edge.fromUri === node ? edge.toUri : edge.fromUri;
          if (!uris.has(other)) {
            if (uris.size >= 64) continue;
            uris.add(other);
            next.push(other);
          }
          edges.set([edge.fromUri, edge.toUri, edge.source].join("\n"), {
            fromUri: edge.fromUri,
            toUri: edge.toUri,
            toKind: edge.toKind,
            source: edge.source,
            threadId: edge.threadId,
            messageId: edge.messageId,
            role: edge.role,
            label: edge.label,
            createdAt: edge.createdAt,
          });
        }
      }
      frontier = next;
    }
    const nodes = yield* resolveBatch(uris, scope);
    return { nodes, edges: [...edges.values()], backlinks, outlinks };
  });

  return ReferenceRegistry.of({ search, resolve, backlinks, graph });
});

export const layer = Layer.effect(ReferenceRegistry, make);
