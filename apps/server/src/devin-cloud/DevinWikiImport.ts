import { findClearTextSecret, PROVISIONAL_AUTHORITY, readSrp } from "@t3tools/srp-engine/engine";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Redacted from "effect/Redacted";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
// oxlint-disable-next-line effecttsgo/node-builtin-import -- imported knowledge lands in the repository's .srp/knowledge on disk, like the SRP engine's own writes
import * as NodeFS from "node:fs";
// oxlint-disable-next-line effecttsgo/node-builtin-import -- imported knowledge lands in the repository's .srp/knowledge on disk, like the SRP engine's own writes
import * as NodePath from "node:path";
// oxlint-disable-next-line effecttsgo/node-builtin-import -- page hashes detect wiki changes between polls
import * as NodeCrypto from "node:crypto";

import * as ServerConfig from "../config.ts";
import { forkParked } from "../serverActivation.ts";
import * as ServerSettings from "../serverSettings.ts";

import {
  configSourceFromSettings,
  DevinCloudError,
  DevinCloudNotConfiguredError,
  type DevinCloudConfig,
  type DevinCloudFailure,
} from "./DevinCloudService.ts";

/**
 * DeepWiki import under SRP (fork addition; SRP by Marcus Frossard
 * Teixeira): generated docs import directly with provenance, marked
 * imported, never manual. Without the settings key nothing is sent.
 */

export const DEVIN_MCP_URL = "https://mcp.devin.ai/mcp";
export const DEEPWIKI_GENERATED_BY = "deepwiki-import";
/** Declared, deliberately below locally verified knowledge: imported, not checked here. */
export const DEEPWIKI_CONFIDENCE = 0.5;

export interface DevinWikiAutoUpdate {
  readonly enabled: boolean;
  readonly intervalMinutes: number;
}

export const DEFAULT_WIKI_AUTO_UPDATE: DevinWikiAutoUpdate = { enabled: true, intervalMinutes: 60 };

export interface DevinWikiImportConfig extends DevinCloudConfig {
  /** MCP endpoint override, for tests and the demo. */
  readonly mcpUrl?: string | undefined;
  readonly autoUpdate?: DevinWikiAutoUpdate | undefined;
  /** Server-side registry file; absent keeps status in the index only. */
  readonly registryPath?: string | undefined;
}

export interface DevinWikiPageChange {
  readonly added: ReadonlyArray<string>;
  readonly changed: ReadonlyArray<string>;
  readonly removed: ReadonlyArray<string>;
}

export interface DevinWikiImportStatus {
  readonly repoName?: string | undefined;
  readonly lastCheckedAt?: string | undefined;
  readonly lastImportedAt?: string | undefined;
  readonly autoUpdate: DevinWikiAutoUpdate;
  readonly lastChange: DevinWikiPageChange | null;
  readonly lastError?: string | undefined;
}

export interface DevinWikiImportResult {
  readonly repoName: string;
  readonly importedAt: string;
  readonly written: ReadonlyArray<string>;
  readonly removed: ReadonlyArray<string>;
}

export class DevinWikiImport extends Context.Service<
  DevinWikiImport,
  {
    readonly importWiki: (input: {
      readonly repositoryRoot: string;
      /** DeepWiki repository name, `owner/repo`. */
      readonly repoName: string;
    }) => Effect.Effect<DevinWikiImportResult, DevinCloudFailure>;
    readonly wikiImportStatus: (
      repositoryRoot: string,
    ) => Effect.Effect<DevinWikiImportStatus, DevinCloudFailure>;
    /**
     * Check now and reimport only changed pages. Failure keeps the last
     * good version and records `lastError` instead of failing.
     */
    readonly checkWikiUpdate: (
      repositoryRoot: string,
    ) => Effect.Effect<DevinWikiImportStatus & { readonly changed: boolean }, DevinCloudFailure>;
    /** Poll every registered import; per-repository failures are recorded, not raised. */
    readonly checkAllRegistered: Effect.Effect<void, never>;
  }
>()("t3/devin-cloud/DevinWikiImport") {}

const slug = (value: string): string =>
  value
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 60)
    .replace(/-+$/g, "") || "section";

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

interface WikiSection {
  readonly title: string | undefined;
  readonly text: string;
}

/** Split wiki markdown at H1/H2 headings; preamble becomes its own section. */
export const splitWikiSections = (text: string): ReadonlyArray<WikiSection> => {
  const sections: Array<{ title: string | undefined; lines: Array<string> }> = [];
  let current: { title: string | undefined; lines: Array<string> } = {
    title: undefined,
    lines: [],
  };
  for (const line of text.split("\n")) {
    const heading = /^#{1,2}\s+(.+?)\s*#*\s*$/.exec(line);
    if (heading?.[1] !== undefined) {
      sections.push(current);
      current = { title: heading[1].trim(), lines: [line] };
    } else {
      current.lines.push(line);
    }
  }
  sections.push(current);
  return sections
    .map((section) => ({ title: section.title, text: section.lines.join("\n").trim() }))
    .filter((section) => section.text.length > 0);
};

interface KnowledgeFile {
  readonly path: string;
  readonly content: string;
}

/** Caps keep one import bounded; what does not fit becomes a formal unknown, never a silent drop. */
export interface DeepWikiKnowledgeCaps {
  readonly maxRecordChars?: number;
  readonly maxTotalChars?: number;
  readonly maxRecords?: number;
}

const DEFAULT_CAPS = { maxRecordChars: 120_000, maxTotalChars: 4_000_000, maxRecords: 500 };

const chunkText = (text: string, maxChars: number): Array<string> => {
  if (text.length <= maxChars) return [text];
  const chunks: Array<string> = [];
  let current = "";
  for (const paragraph of text.split(/\n{2,}/)) {
    const pieces =
      paragraph.length <= maxChars
        ? [paragraph]
        : Array.from({ length: Math.ceil(paragraph.length / maxChars) }, (_, index) =>
            paragraph.slice(index * maxChars, (index + 1) * maxChars),
          );
    for (const piece of pieces) {
      if (current.length > 0 && current.length + piece.length + 2 > maxChars) {
        chunks.push(current);
        current = piece;
      } else {
        current = current.length === 0 ? piece : `${current}\n\n${piece}`;
      }
    }
  }
  if (current.length > 0) chunks.push(current);
  return chunks;
};

/**
 * Wiki text to knowledge records: one page per section, an index, and a
 * formal unknown over the caps. `x-refs` is detected, never inferred.
 */
export const buildDeepWikiKnowledgeFiles = (input: {
  readonly repositoryRoot: string;
  readonly repoName: string;
  readonly importedAt: string;
  readonly structureText: string;
  readonly contentsText: string;
  readonly caps?: DeepWikiKnowledgeCaps;
}): ReadonlyArray<KnowledgeFile> => {
  const caps = { ...DEFAULT_CAPS, ...input.caps };
  // Same identity derivation as the engine's proposal shell: declared
  // repository id when present, provisional authority otherwise.
  const read = readSrp(input.repositoryRoot);
  const repositoryId =
    read.repositoryId ??
    `urn:srp:${PROVISIONAL_AUTHORITY}:repository:${slug(NodePath.basename(NodePath.resolve(input.repositoryRoot)))}`;
  const parts = repositoryId.split(":");
  const authority = parts[2] ?? PROVISIONAL_AUTHORITY;
  const repoSlug = slug(input.repoName.replace("/", "-"));
  const provenance = (tool: string) => ({
    source: `deepwiki:${input.repoName}`,
    imported_at: input.importedAt,
    tool,
    repository: input.repoName,
    confidence: DEEPWIKI_CONFIDENCE,
  });
  const refsFor = (text: string): Array<string> =>
    [
      ...new Set(
        read.contracts.flatMap((contract) =>
          contract.paths.some((declared) => {
            const prefix = declared.split("*")[0]?.replace(/\/+$/, "") ?? "";
            return prefix.length >= 3 && text.includes(prefix);
          })
            ? [contract.identity]
            : [],
        ),
      ),
    ].sort();

  interface PageEntry {
    readonly title: string;
    readonly text: string;
    readonly tool: string;
    readonly nameSuffix: string | undefined;
  }
  const sections = splitWikiSections(input.contentsText);
  const single = sections.length <= 1 && input.structureText.trim().length === 0;
  const entries: Array<PageEntry> = [];
  const addEntry = (entry: Omit<PageEntry, "text"> & { readonly text: string }): void => {
    const chunks = chunkText(entry.text, caps.maxRecordChars);
    chunks.forEach((chunk, index) => {
      entries.push({
        title:
          chunks.length > 1 ? `${entry.title} (part ${index + 1}/${chunks.length})` : entry.title,
        text: chunk,
        tool: entry.tool,
        nameSuffix:
          chunks.length > 1
            ? `${entry.nameSuffix ?? "overview"}-part-${index + 1}`
            : entry.nameSuffix,
      });
    });
  };
  if (input.structureText.trim().length > 0) {
    addEntry({
      title: `DeepWiki structure: ${input.repoName}`,
      text: input.structureText.trim(),
      tool: "read_wiki_structure via Devin MCP",
      nameSuffix: "structure",
    });
  }
  for (const section of sections) {
    addEntry({
      title: section.title ?? `DeepWiki: ${input.repoName}`,
      text: section.text,
      tool: "read_wiki_contents via Devin MCP",
      nameSuffix: single ? undefined : (section.title ?? "overview"),
    });
  }

  const kept: Array<PageEntry> = [];
  const omitted: Array<string> = [];
  let keptChars = 0;
  for (const entry of entries) {
    if (kept.length >= caps.maxRecords || keptChars + entry.text.length > caps.maxTotalChars) {
      omitted.push(entry.title);
    } else {
      kept.push(entry);
      keptChars += entry.text.length;
    }
  }

  const usedNames = new Set<string>();
  const claimName = (base: string): string => {
    let name = base;
    for (let attempt = 2; usedNames.has(name); attempt += 1) name = `${base}-${attempt}`;
    usedNames.add(name);
    return name;
  };
  const pages: Array<{
    slug: string;
    title: string;
    id: string;
    file: string;
    refs: Array<string>;
    hash: string;
  }> = [];
  const files: Array<KnowledgeFile> = kept.map((entry) => {
    const name = claimName(
      entry.nameSuffix === undefined
        ? `deepwiki-${repoSlug}`
        : `deepwiki-${repoSlug}-${slug(entry.nameSuffix)}`,
    );
    const id = `urn:srp:${authority}:knowledge:${repoSlug}/${name}`;
    const refs = refsFor(entry.text);
    pages.push({
      slug: name,
      title: entry.title,
      id,
      file: `.srp/knowledge/${name}.json`,
      refs,
      hash: NodeCrypto.createHash("sha256").update(`${entry.title}\n${entry.text}`).digest("hex"),
    });
    return {
      path: `.srp/knowledge/${name}.json`,
      content: `${JSON.stringify(
        {
          id,
          type: "imported-documentation",
          "x-kind": "deepwiki-import",
          "x-slug": name,
          "x-refs": refs,
          definition: { label: entry.title, description: entry.text },
          issuer: repositoryId,
          provenance: provenance(entry.tool),
          confidence: {
            value: DEEPWIKI_CONFIDENCE,
            basis:
              "Imported from DeepWiki generated documentation; not verified against the local repository.",
          },
          generated_by: DEEPWIKI_GENERATED_BY,
        },
        null,
        2,
      )}\n`,
    };
  });

  if (omitted.length > 0) {
    const name = claimName(`deepwiki-${repoSlug}-overflow`);
    files.push({
      path: `.srp/knowledge/${name}.json`,
      content: `${JSON.stringify(
        {
          id: `urn:srp:${authority}:knowledge:${repoSlug}/${name}`,
          type: "formal-unknown",
          "x-kind": "deepwiki-import",
          "x-slug": name,
          unknown_id: `deepwiki-overflow-${repoSlug}`,
          question: `DeepWiki import for ${input.repoName} omitted ${omitted.length} page(s) over the import caps (${caps.maxRecords} records / ${caps.maxTotalChars} chars): ${omitted.join("; ")}. The omitted documentation is not in .srp/knowledge.`,
          owner: "repository owner",
          resolution_condition:
            "Raise the import caps deliberately or import a narrower wiki, then reimport; until then treat the omitted pages as unknown, not absent.",
          source: `deepwiki:${input.repoName}`,
          "x-omitted": omitted,
          issuer: repositoryId,
          provenance: provenance("read_wiki_contents via Devin MCP"),
          generated_by: DEEPWIKI_GENERATED_BY,
        },
        null,
        2,
      )}\n`,
    });
  }

  const indexName = claimName("deepwiki-index");
  files.push({
    path: `.srp/knowledge/${indexName}.json`,
    content: `${JSON.stringify(
      {
        id: `urn:srp:${authority}:knowledge:${repoSlug}/${indexName}`,
        type: "imported-documentation-index",
        "x-kind": "deepwiki-index",
        "x-slug": indexName,
        definition: {
          label: `DeepWiki index: ${input.repoName}`,
          description: `${pages.length} imported DeepWiki page(s) for ${input.repoName}, imported ${input.importedAt}. Search declared knowledge (srp.searchKnowledge) or read a page record by slug; pages are generated documentation with declared confidence, not locally verified knowledge.`,
        },
        issuer: repositoryId,
        provenance: provenance("read_wiki_structure + read_wiki_contents via Devin MCP"),
        confidence: {
          value: DEEPWIKI_CONFIDENCE,
          basis:
            "Imported from DeepWiki generated documentation; not verified against the local repository.",
        },
        "x-repository": input.repoName,
        "x-imported-at": input.importedAt,
        "x-pages": pages,
        ...(omitted.length > 0 ? { "x-omitted": omitted } : {}),
        generated_by: DEEPWIKI_GENERATED_BY,
      },
      null,
      2,
    )}\n`,
  });
  return files;
};

const isImportedKnowledge = (content: string): boolean => {
  try {
    const parsed: unknown = JSON.parse(content);
    if (!isRecord(parsed) || parsed["generated_by"] !== DEEPWIKI_GENERATED_BY) return false;
    const provenance = parsed["provenance"];
    return (
      isRecord(provenance) &&
      typeof provenance["source"] === "string" &&
      provenance["source"].startsWith("deepwiki:")
    );
  } catch {
    return false;
  }
};

/**
 * Write imported files and remove stale imported ones. A target that
 * already holds manually approved knowledge is a conflict, never an
 * overwrite; symlinks are refused, as in the SRP engine.
 */
const writeImportedKnowledge = (
  repositoryRoot: string,
  files: ReadonlyArray<KnowledgeFile>,
  /** When set, only these paths are (re)written; the rest stay as they are. */
  onlyPaths?: ReadonlySet<string>,
): { written: Array<string>; removed: Array<string> } => {
  const root = NodePath.resolve(repositoryRoot);
  if (!NodeFS.existsSync(root) || !NodeFS.lstatSync(root).isDirectory()) {
    throw new Error(`repository root is not an existing directory: ${repositoryRoot}`);
  }
  for (const segment of [".srp", NodePath.join(".srp", "knowledge")]) {
    const dir = NodePath.join(root, segment);
    if (NodeFS.existsSync(dir) && NodeFS.lstatSync(dir).isSymbolicLink()) {
      throw new Error(`${segment} is a symlink; refusing to write imported knowledge through it`);
    }
  }
  const knowledgeDir = NodePath.join(root, ".srp", "knowledge");
  const existingImported = new Set<string>();
  if (NodeFS.existsSync(knowledgeDir)) {
    for (const name of NodeFS.readdirSync(knowledgeDir)) {
      if (!/^deepwiki-.*\.json$/.test(name)) continue;
      const path = NodePath.join(knowledgeDir, name);
      if (NodeFS.lstatSync(path).isSymbolicLink()) continue;
      if (isImportedKnowledge(NodeFS.readFileSync(path, "utf8"))) {
        existingImported.add(`.srp/knowledge/${name}`);
      }
    }
  }
  for (const file of files) {
    const secretField = findClearTextSecret(file.content);
    if (secretField !== undefined) {
      throw new Error(
        `wiki content for ${file.path} contains a clear-text ${secretField} value; refusing to record it in .srp/`,
      );
    }
    const target = NodePath.join(root, file.path);
    if (NodeFS.existsSync(target)) {
      if (NodeFS.lstatSync(target).isSymbolicLink()) {
        throw new Error(`${file.path} is a symlink; refusing to overwrite it`);
      }
      if (!existingImported.has(file.path)) {
        throw new Error(
          `${file.path} already exists and is not imported DeepWiki knowledge; refusing to overwrite manually approved knowledge`,
        );
      }
    }
  }

  NodeFS.mkdirSync(knowledgeDir, { recursive: true });
  const written: Array<string> = [];
  for (const file of files) {
    if (onlyPaths !== undefined && !onlyPaths.has(file.path)) continue;
    const target = NodePath.join(root, file.path);
    const temporary = `${target}.tmp-${process.pid}`;
    NodeFS.writeFileSync(temporary, file.content);
    NodeFS.renameSync(temporary, target);
    written.push(file.path);
  }
  const removed: Array<string> = [];
  const keep = new Set(files.map((file) => file.path));
  for (const stale of existingImported) {
    if (keep.has(stale)) continue;
    NodeFS.rmSync(NodePath.join(root, stale));
    removed.push(stale);
  }
  return { written: written.sort(), removed: removed.sort() };
};

/** JSON-RPC payload from a JSON body or an SSE stream (`data:` lines). */
const parseJsonRpcBody = (body: string, id: number): Record<string, unknown> | undefined => {
  const candidates: Array<unknown> = [];
  const trimmed = body.trim();
  if (trimmed.length === 0) return undefined;
  try {
    candidates.push(JSON.parse(trimmed) as unknown);
  } catch {
    for (const line of trimmed.split("\n")) {
      const data = line.trim();
      if (!data.startsWith("data:")) continue;
      const payload = data.slice("data:".length).trim();
      if (payload.length === 0 || payload === "[DONE]") continue;
      try {
        candidates.push(JSON.parse(payload) as unknown);
      } catch {
        // A non-JSON SSE line is not the response; keep looking.
      }
    }
  }
  const records = candidates.filter(isRecord);
  return records.find((record) => record["id"] === id) ?? records.at(-1);
};

const jsonRpcErrorDetail = (error: Record<string, unknown>): string =>
  typeof error["message"] === "string" ? error["message"] : JSON.stringify(error).slice(0, 300);

const toolResultText = (result: unknown): string | undefined => {
  if (!isRecord(result)) return undefined;
  const content = result["content"];
  if (Array.isArray(content)) {
    const texts = content.flatMap((item) =>
      isRecord(item) && item["type"] === "text" && typeof item["text"] === "string"
        ? [item["text"]]
        : [],
    );
    if (texts.length > 0) return texts.join("\n");
  }
  const structured = result["structuredContent"];
  if (isRecord(structured)) {
    const inner = structured["result"];
    if (typeof inner === "string") return inner;
    if (inner !== undefined) return JSON.stringify(inner, null, 2);
  }
  if (typeof structured === "string") return structured;
  return undefined;
};

interface RegistryEntry {
  readonly cwd: string;
  readonly repoName: string;
  readonly lastCheckedAt?: string;
  readonly lastImportedAt?: string;
  readonly lastChange: DevinWikiPageChange | null;
  readonly lastError?: string;
  readonly pageHashes: Readonly<Record<string, string>>;
}

const readRegistry = (registryPath: string | undefined): Record<string, RegistryEntry> => {
  if (registryPath === undefined || !NodeFS.existsSync(registryPath)) return {};
  try {
    const parsed: unknown = JSON.parse(NodeFS.readFileSync(registryPath, "utf8"));
    if (isRecord(parsed) && isRecord(parsed["imports"])) {
      return parsed["imports"] as Record<string, RegistryEntry>;
    }
  } catch {
    // A corrupt registry is rebuilt from the index on the next check.
  }
  return {};
};

const writeRegistry = (
  registryPath: string | undefined,
  imports: Record<string, RegistryEntry>,
): void => {
  if (registryPath === undefined) return;
  NodeFS.mkdirSync(NodePath.dirname(registryPath), { recursive: true });
  const temporary = `${registryPath}.tmp-${process.pid}`;
  NodeFS.writeFileSync(temporary, `${JSON.stringify({ version: 1, imports }, null, 2)}\n`);
  NodeFS.renameSync(temporary, registryPath);
};

/** Previous import state from the index record, when the registry has none. */
const indexState = (
  repositoryRoot: string,
):
  | { repoName: string; lastImportedAt?: string; pageHashes: Record<string, string> }
  | undefined => {
  const indexPath = NodePath.join(
    NodePath.resolve(repositoryRoot),
    ".srp",
    "knowledge",
    "deepwiki-index.json",
  );
  if (!NodeFS.existsSync(indexPath) || NodeFS.lstatSync(indexPath).isSymbolicLink())
    return undefined;
  try {
    const parsed: unknown = JSON.parse(NodeFS.readFileSync(indexPath, "utf8"));
    if (!isRecord(parsed) || typeof parsed["x-repository"] !== "string") return undefined;
    const pageHashes: Record<string, string> = {};
    if (Array.isArray(parsed["x-pages"])) {
      for (const page of parsed["x-pages"]) {
        if (
          isRecord(page) &&
          typeof page["slug"] === "string" &&
          typeof page["hash"] === "string"
        ) {
          pageHashes[page["slug"]] = page["hash"];
        }
      }
    }
    return {
      repoName: parsed["x-repository"],
      ...(typeof parsed["x-imported-at"] === "string"
        ? { lastImportedAt: parsed["x-imported-at"] }
        : {}),
      pageHashes,
    };
  } catch {
    return undefined;
  }
};

/** Slug to content hash for every built page (index excluded). */
const pageHashesOf = (files: ReadonlyArray<KnowledgeFile>): Record<string, string> => {
  const hashes: Record<string, string> = {};
  for (const file of files) {
    const parsed: unknown = JSON.parse(file.content);
    if (!isRecord(parsed) || parsed["x-kind"] === "deepwiki-index") continue;
    const slugValue = typeof parsed["x-slug"] === "string" ? parsed["x-slug"] : undefined;
    if (slugValue === undefined) continue;
    const definition = isRecord(parsed["definition"]) ? parsed["definition"] : {};
    const label = typeof definition["label"] === "string" ? definition["label"] : "";
    const description =
      typeof definition["description"] === "string"
        ? definition["description"]
        : typeof parsed["question"] === "string"
          ? parsed["question"]
          : "";
    hashes[slugValue] = NodeCrypto.createHash("sha256")
      .update(`${label}\n${description}`)
      .digest("hex");
  }
  return hashes;
};

const diffHashes = (
  previous: Readonly<Record<string, string>>,
  next: Readonly<Record<string, string>>,
): DevinWikiPageChange => ({
  added: Object.keys(next)
    .filter((slugValue) => !(slugValue in previous))
    .sort(),
  changed: Object.keys(next)
    .filter((slugValue) => slugValue in previous && previous[slugValue] !== next[slugValue])
    .sort(),
  removed: Object.keys(previous)
    .filter((slugValue) => !(slugValue in next))
    .sort(),
});

const make = Effect.fn("DevinWikiImport.make")(function* (
  configSource: Effect.Effect<DevinWikiImportConfig | undefined, DevinCloudFailure>,
) {
  const httpClient = yield* HttpClient.HttpClient;

  const resolveConfig = Effect.fn("DevinWikiImport.resolveConfig")(function* () {
    const config = yield* configSource;
    return {
      config,
      autoUpdate: config?.autoUpdate ?? DEFAULT_WIKI_AUTO_UPDATE,
      registryPath: config?.registryPath,
    };
  });

  const statusOf = (
    repositoryRoot: string,
    autoUpdate: DevinWikiAutoUpdate,
    registryPath: string | undefined,
  ): DevinWikiImportStatus => {
    const cwd = NodePath.resolve(repositoryRoot);
    const entry = readRegistry(registryPath)[cwd];
    if (entry !== undefined) {
      return {
        repoName: entry.repoName,
        ...(entry.lastCheckedAt === undefined ? {} : { lastCheckedAt: entry.lastCheckedAt }),
        ...(entry.lastImportedAt === undefined ? {} : { lastImportedAt: entry.lastImportedAt }),
        autoUpdate,
        lastChange: entry.lastChange,
        ...(entry.lastError === undefined ? {} : { lastError: entry.lastError }),
      };
    }
    const index = indexState(repositoryRoot);
    return {
      ...(index === undefined ? {} : { repoName: index.repoName }),
      ...(index?.lastImportedAt === undefined ? {} : { lastImportedAt: index.lastImportedAt }),
      autoUpdate,
      lastChange: null,
    };
  };

  const recordEntry = (registryPath: string | undefined, entry: RegistryEntry): void => {
    if (registryPath === undefined) return;
    const imports = readRegistry(registryPath);
    imports[entry.cwd] = entry;
    writeRegistry(registryPath, imports);
  };

  /** Fetch the wiki over MCP; the key never echoes back, even in an error body. */
  const fetchWiki = Effect.fn("DevinWikiImport.fetchWiki")(function* (
    config: DevinWikiImportConfig,
    repoName: string,
  ) {
    const apiKey = Redacted.value(config.apiKey);
    const scrub = (text: string): string => text.split(apiKey).join("[redacted]");
    const fail = (detail: string, status?: number) =>
      new DevinCloudError({
        operation: "importWiki",
        ...(status === undefined ? {} : { status }),
        detail: scrub(detail),
      });
    const url = config.mcpUrl ?? DEVIN_MCP_URL;
    let sessionId: string | undefined;
    let protocolVersion: string | undefined;

    const rpc = Effect.fn("DevinWikiImport.rpc")(function* (
      payload: Record<string, unknown>,
      expectResponse: boolean,
    ) {
      const headers: Record<string, string> = {
        authorization: `Bearer ${apiKey}`,
        accept: "application/json, text/event-stream",
        ...(config.organizationId === undefined || config.organizationId.length === 0
          ? {}
          : { "x-org-id": config.organizationId }),
        ...(sessionId === undefined ? {} : { "mcp-session-id": sessionId }),
        ...(protocolVersion === undefined ? {} : { "mcp-protocol-version": protocolVersion }),
      };
      const request = yield* HttpClientRequest.post(url).pipe(
        HttpClientRequest.setHeaders(headers),
        HttpClientRequest.bodyJson(payload),
        Effect.mapError((cause) => fail(cause.message)),
      );
      const response = yield* httpClient
        .execute(request)
        .pipe(Effect.mapError((cause) => fail(`transport error: ${cause.message}`)));
      const returnedSession = response.headers["mcp-session-id"];
      if (typeof returnedSession === "string" && returnedSession.length > 0) {
        sessionId = returnedSession;
      }
      const body = yield* response.text.pipe(
        Effect.mapError((cause) => fail(cause.message, response.status)),
      );
      if (response.status < 200 || response.status >= 300) {
        return yield* fail(
          `Devin MCP request failed: ${body.slice(0, 300) || "empty response body"}`,
          response.status,
        );
      }
      if (!expectResponse) return undefined;
      const id = typeof payload["id"] === "number" ? payload["id"] : 0;
      const message = parseJsonRpcBody(body, id);
      if (message === undefined) {
        return yield* fail("Devin MCP response was neither JSON nor SSE JSON-RPC", response.status);
      }
      if (isRecord(message["error"])) {
        return yield* fail(`Devin MCP error: ${jsonRpcErrorDetail(message["error"])}`);
      }
      return message["result"];
    });

    const callTool = Effect.fn("DevinWikiImport.callTool")(function* (id: number, name: string) {
      const result = yield* rpc(
        { jsonrpc: "2.0", id, method: "tools/call", params: { name, arguments: { repoName } } },
        true,
      );
      const text = toolResultText(result);
      if (isRecord(result) && result["isError"] === true) {
        return yield* fail(`${name} failed: ${(text ?? "tool returned an error").slice(0, 300)}`);
      }
      if (text === undefined) return yield* fail(`${name} returned no text content`);
      return text;
    });

    const initialized = yield* rpc(
      {
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: {
          protocolVersion: "2025-03-26",
          capabilities: {},
          clientInfo: { name: "t3code-srp", version: "0.1.0" },
        },
      },
      true,
    );
    if (isRecord(initialized) && typeof initialized["protocolVersion"] === "string") {
      protocolVersion = initialized["protocolVersion"];
    }
    yield* rpc({ jsonrpc: "2.0", method: "notifications/initialized" }, false);
    const structureText = yield* callTool(2, "read_wiki_structure");
    const contentsText = yield* callTool(3, "read_wiki_contents");
    if (contentsText.trim().length === 0) {
      return yield* fail(`DeepWiki returned empty contents for ${repoName}; nothing was written`);
    }
    return { structureText, contentsText };
  });

  /**
   * Fetch, diff by page hash against the registry/index, rewrite only
   * added/changed pages (plus the index), remove stale imported pages,
   * and record the outcome. No change rewrites nothing in the repo.
   */
  const applyImport = Effect.fn("DevinWikiImport.applyImport")(function* (input: {
    readonly repositoryRoot: string;
    readonly repoName: string;
    readonly config: DevinWikiImportConfig;
  }) {
    const { structureText, contentsText } = yield* fetchWiki(input.config, input.repoName);
    const nowIso = DateTime.formatIso(yield* DateTime.now);
    const cwd = NodePath.resolve(input.repositoryRoot);
    return yield* Effect.try({
      try: () => {
        const files = buildDeepWikiKnowledgeFiles({
          repositoryRoot: input.repositoryRoot,
          repoName: input.repoName,
          importedAt: nowIso,
          structureText,
          contentsText,
        });
        const hashes = pageHashesOf(files);
        const previousEntry = readRegistry(input.config.registryPath)[cwd];
        const previousHashes =
          previousEntry?.pageHashes ?? indexState(input.repositoryRoot)?.pageHashes ?? {};
        const change = diffHashes(previousHashes, hashes);
        const changed = change.added.length + change.changed.length + change.removed.length > 0;
        const indexPath = ".srp/knowledge/deepwiki-index.json";
        const indexMissing = !NodeFS.existsSync(NodePath.join(cwd, indexPath));
        const onlyPaths = new Set<string>([
          ...[...change.added, ...change.changed].map(
            (slugValue) => `.srp/knowledge/${slugValue}.json`,
          ),
          ...(changed || indexMissing ? [indexPath] : []),
        ]);
        const { written, removed } = writeImportedKnowledge(input.repositoryRoot, files, onlyPaths);
        const lastImportedAt = changed ? nowIso : (previousEntry?.lastImportedAt ?? nowIso);
        recordEntry(input.config.registryPath, {
          cwd,
          repoName: input.repoName,
          lastCheckedAt: nowIso,
          lastImportedAt,
          lastChange: changed ? change : (previousEntry?.lastChange ?? change),
          pageHashes: hashes,
        });
        return {
          result: { repoName: input.repoName, importedAt: lastImportedAt, written, removed },
          change,
          changed,
        };
      },
      catch: (cause) =>
        new DevinCloudError({
          operation: "importWiki",
          detail: cause instanceof Error ? cause.message : String(cause),
        }),
    });
  });

  const importWiki: DevinWikiImport["Service"]["importWiki"] = Effect.fn(
    "DevinWikiImport.importWiki",
  )(function* (input) {
    const repoName = input.repoName.trim();
    if (!/^[^/\s]+\/[^/\s]+$/.test(repoName)) {
      return yield* new DevinCloudError({
        operation: "importWiki",
        detail: `repoName must be "owner/repo", got "${repoName}"; nothing was sent or written`,
      });
    }
    const { config } = yield* resolveConfig();
    if (config === undefined || Redacted.value(config.apiKey).length === 0) {
      return yield* new DevinCloudNotConfiguredError();
    }
    const applied = yield* applyImport({ repositoryRoot: input.repositoryRoot, repoName, config });
    return applied.result;
  });

  const wikiImportStatus: DevinWikiImport["Service"]["wikiImportStatus"] = Effect.fn(
    "DevinWikiImport.wikiImportStatus",
  )(function* (repositoryRoot) {
    const { autoUpdate, registryPath } = yield* resolveConfig();
    return statusOf(repositoryRoot, autoUpdate, registryPath);
  });

  const checkWikiUpdate: DevinWikiImport["Service"]["checkWikiUpdate"] = Effect.fn(
    "DevinWikiImport.checkWikiUpdate",
  )(function* (repositoryRoot) {
    const { config, autoUpdate, registryPath } = yield* resolveConfig();
    const cwd = NodePath.resolve(repositoryRoot);
    const previous = readRegistry(registryPath)[cwd];
    const repoName = previous?.repoName ?? indexState(repositoryRoot)?.repoName;
    if (repoName === undefined) {
      return yield* new DevinCloudError({
        operation: "checkWikiUpdate",
        detail:
          "no DeepWiki documentation has been imported for this repository yet; import it first",
      });
    }
    const nowIso = DateTime.formatIso(yield* DateTime.now);
    const recordFailure = (message: string): void => {
      recordEntry(registryPath, {
        cwd,
        repoName,
        lastCheckedAt: nowIso,
        ...(previous?.lastImportedAt === undefined
          ? {}
          : { lastImportedAt: previous.lastImportedAt }),
        lastChange: previous?.lastChange ?? null,
        lastError: message,
        pageHashes: previous?.pageHashes ?? indexState(repositoryRoot)?.pageHashes ?? {},
      });
    };
    if (config === undefined || Redacted.value(config.apiKey).length === 0) {
      // No key: send nothing, keep the last good version, say so in status.
      recordFailure(new DevinCloudNotConfiguredError().message);
      return { ...statusOf(repositoryRoot, autoUpdate, registryPath), changed: false };
    }
    return yield* applyImport({ repositoryRoot, repoName, config }).pipe(
      Effect.map((applied) => ({
        ...statusOf(repositoryRoot, autoUpdate, registryPath),
        changed: applied.changed,
      })),
      Effect.catch((error) =>
        Effect.sync(() => {
          recordFailure(error.message);
          return { ...statusOf(repositoryRoot, autoUpdate, registryPath), changed: false };
        }),
      ),
    );
  });

  const checkAllRegistered: DevinWikiImport["Service"]["checkAllRegistered"] = Effect.gen(
    function* () {
      const { registryPath } = yield* resolveConfig().pipe(
        Effect.orElseSucceed(() => ({
          config: undefined,
          autoUpdate: DEFAULT_WIKI_AUTO_UPDATE,
          registryPath: undefined,
        })),
      );
      for (const entry of Object.values(readRegistry(registryPath))) {
        yield* checkWikiUpdate(entry.cwd).pipe(Effect.catch(() => Effect.void));
      }
    },
  );

  return DevinWikiImport.of({ importWiki, wikiImportStatus, checkWikiUpdate, checkAllRegistered });
});

/** Importer with an explicitly injected configuration, for tests and the demo. */
export const layer = (config: DevinWikiImportConfig) =>
  Layer.effect(DevinWikiImport, make(Effect.succeed(config)));

/**
 * Importer reading the same T3-settings Devin credential as the cloud
 * service, plus the auto-update polling settings; the registry lives in
 * the server base dir. Without a key the config still resolves (empty
 * key) so status works and the worker sends nothing.
 */
export const layerFromSettings = Layer.effect(
  DevinWikiImport,
  Effect.gen(function* () {
    const settings = yield* ServerSettings.ServerSettingsService;
    const serverConfig = yield* ServerConfig.ServerConfig;
    const baseSource = yield* configSourceFromSettings;
    const registryPath = NodePath.join(serverConfig.baseDir, "devin-wiki-imports.json");
    const configSource = Effect.gen(function* () {
      const base = yield* baseSource;
      const current = yield* settings.getSettings.pipe(
        Effect.mapError(
          (cause) =>
            new DevinCloudError({
              operation: "configure",
              detail: "could not read T3 settings",
              cause,
            }),
        ),
      );
      return {
        apiKey: base?.apiKey ?? Redacted.make(""),
        ...(base?.organizationId === undefined ? {} : { organizationId: base.organizationId }),
        autoUpdate: current.devinCloud.wikiAutoUpdate,
        registryPath,
      } satisfies DevinWikiImportConfig;
    });
    return yield* make(configSource);
  }),
);

/**
 * Polling worker (no webhook exists to presume): re-checks registered
 * wiki imports on the declared interval, reimporting only changed
 * pages. Disabled in settings, or without a key, it sends nothing.
 */
export const layerAutoUpdateWorker = Layer.effectDiscard(
  Effect.gen(function* () {
    const wiki = yield* DevinWikiImport;
    const settings = yield* ServerSettings.ServerSettingsService;
    const loop = Effect.gen(function* () {
      const current = yield* settings.getSettings.pipe(Effect.orElseSucceed(() => undefined));
      const autoUpdate = current?.devinCloud.wikiAutoUpdate ?? DEFAULT_WIKI_AUTO_UPDATE;
      if (autoUpdate.enabled) yield* wiki.checkAllRegistered;
      yield* Effect.sleep(Duration.minutes(Math.max(5, autoUpdate.intervalMinutes)));
    }).pipe(Effect.forever);
    yield* forkParked(loop);
  }),
);
