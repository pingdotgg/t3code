import { buildAgentContext, searchKnowledge, validateSrp } from "@t3tools/srp-engine/engine";
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Redacted from "effect/Redacted";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
// oxlint-disable-next-line effecttsgo/node-builtin-import -- fixture repo on disk for the real SRP engine
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
// oxlint-disable-next-line effecttsgo/node-builtin-import -- fixture repo on disk for the real SRP engine
import * as NodePath from "node:path";

import * as DevinWiki from "./DevinWikiImport.ts";

interface RecordedRequest {
  readonly method: string | undefined;
  readonly tool: string | undefined;
  readonly headers: Readonly<Record<string, string>>;
  readonly body: unknown;
}

const STRUCTURE = "Pages:\n- Overview\n- Architecture";
const CONTENTS_V1 = [
  "# Overview",
  "The widget pipeline lives under packages/contracts/ and feeds the server.",
  "UNIQUE_BODY_MARKER_OVERVIEW",
  "",
  "## Architecture",
  "Requests flow through the gateway into the widget store.",
].join("\n");
const CONTENTS_V2 = ["# Overview", "Rewritten overview of the widget pipeline."].join("\n");

const mockMcp = (
  requests: Array<RecordedRequest>,
  options: {
    readonly transport?: "json" | "sse";
    readonly contents?: string;
    readonly structuredContents?: boolean;
    readonly failWithKey?: boolean;
  } = {},
) =>
  Layer.succeed(
    HttpClient.HttpClient,
    HttpClient.make((request) =>
      Effect.suspend(() => {
        const text =
          request.body._tag === "Uint8Array" ? new TextDecoder().decode(request.body.body) : "";
        const body = (text.length > 0 ? JSON.parse(text) : {}) as Record<string, unknown>;
        const params = (body["params"] ?? {}) as Record<string, unknown>;
        requests.push({
          method: typeof body["method"] === "string" ? body["method"] : undefined,
          tool: typeof params["name"] === "string" ? params["name"] : undefined,
          headers: request.headers,
          body,
        });
        if (options.failWithKey === true) {
          return Effect.succeed(
            HttpClientResponse.fromWeb(
              request,
              new Response("unauthorized for cog_test-only", { status: 401 }),
            ),
          );
        }
        const toolText =
          params["name"] === "read_wiki_structure" ? STRUCTURE : (options.contents ?? CONTENTS_V1);
        const result =
          body["method"] === "initialize"
            ? { protocolVersion: "2025-03-26", capabilities: {}, serverInfo: { name: "devin" } }
            : params["name"] === "read_wiki_contents" && options.structuredContents === true
              ? { structuredContent: { result: toolText } }
              : { content: [{ type: "text", text: toolText }] };
        const payload = JSON.stringify({ jsonrpc: "2.0", id: body["id"] ?? null, result });
        const isNotification = body["method"] === "notifications/initialized";
        return Effect.succeed(
          HttpClientResponse.fromWeb(
            request,
            new Response(
              isNotification
                ? null
                : options.transport === "sse"
                  ? `event: message\ndata: ${payload}\n\n`
                  : payload,
              {
                status: isNotification ? 202 : 200,
                headers: {
                  "content-type":
                    options.transport === "sse" ? "text/event-stream" : "application/json",
                  ...(body["method"] === "initialize" ? { "mcp-session-id": "mcp-session-1" } : {}),
                },
              },
            ),
          ),
        );
      }),
    ),
  );

const layerWiki = (requests: Array<RecordedRequest>, options?: Parameters<typeof mockMcp>[1]) =>
  DevinWiki.layer({ apiKey: Redacted.make("cog_test-only"), organizationId: "org-test123" }).pipe(
    Layer.provide(mockMcp(requests, options)),
  );

const makeDeclaredRepo = (): string => {
  const root = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3code-devin-wiki-"));
  NodeFS.mkdirSync(NodePath.join(root, ".srp", "contracts"), { recursive: true });
  NodeFS.mkdirSync(NodePath.join(root, ".srp", "knowledge"), { recursive: true });
  NodeFS.writeFileSync(
    NodePath.join(root, ".srp", "manifest.yaml"),
    "repository:\n  id: urn:srp:example.org:repository:fixture\n",
  );
  NodeFS.writeFileSync(
    NodePath.join(root, ".srp", "contracts", "contracts.json"),
    JSON.stringify({
      identity: "urn:srp:example.org:contract:fixture/contracts",
      compatibility: "unknown",
      "x-paths": ["packages/contracts/"],
    }),
  );
  // Manually approved knowledge, including a deepwiki-named file without
  // the import marker: reimport must never touch either.
  NodeFS.writeFileSync(
    NodePath.join(root, ".srp", "knowledge", "manual-rule.json"),
    JSON.stringify({
      id: "urn:srp:example.org:knowledge:fixture/manual-rule",
      type: "business-rule",
    }),
  );
  NodeFS.writeFileSync(
    NodePath.join(root, ".srp", "knowledge", "deepwiki-manual.json"),
    JSON.stringify({
      id: "urn:srp:example.org:knowledge:fixture/deepwiki-manual",
      type: "business-rule",
    }),
  );
  // Stale imported page from a previous import: replaced on reimport.
  NodeFS.writeFileSync(
    NodePath.join(root, ".srp", "knowledge", "deepwiki-example-repo-stale.json"),
    JSON.stringify({
      id: "urn:srp:example.org:knowledge:example-repo/deepwiki-example-repo-stale",
      type: "imported-documentation",
      "x-kind": "deepwiki-import",
      generated_by: "deepwiki-import",
      provenance: { source: "deepwiki:example/repo" },
    }),
  );
  return root;
};

const readRecord = (root: string, name: string): Record<string, unknown> =>
  JSON.parse(NodeFS.readFileSync(NodePath.join(root, ".srp", "knowledge", name), "utf8")) as Record<
    string,
    unknown
  >;

describe("DevinWikiImport", () => {
  it.effect("imports wiki pages + index directly with provenance, refs and stale removal", () =>
    Effect.gen(function* () {
      const requests: Array<RecordedRequest> = [];
      const root = makeDeclaredRepo();
      const result = yield* Effect.gen(function* () {
        const wiki = yield* DevinWiki.DevinWikiImport;
        return yield* wiki.importWiki({ repositoryRoot: root, repoName: "example/repo" });
      }).pipe(Effect.provide(layerWiki(requests)));

      expect(requests.map((r) => r.method)).toEqual([
        "initialize",
        "notifications/initialized",
        "tools/call",
        "tools/call",
      ]);
      expect(requests.map((r) => r.tool)).toEqual([
        undefined,
        undefined,
        "read_wiki_structure",
        "read_wiki_contents",
      ]);
      expect(requests[0]?.headers["authorization"]).toBe("Bearer cog_test-only");
      expect(requests[0]?.headers["x-org-id"]).toBe("org-test123");
      expect(requests[2]?.headers["mcp-session-id"]).toBe("mcp-session-1");
      expect(requests[2]?.body).toMatchObject({
        params: { name: "read_wiki_structure", arguments: { repoName: "example/repo" } },
      });

      expect(result.written).toEqual([
        ".srp/knowledge/deepwiki-example-repo-architecture.json",
        ".srp/knowledge/deepwiki-example-repo-overview.json",
        ".srp/knowledge/deepwiki-example-repo-structure.json",
        ".srp/knowledge/deepwiki-index.json",
      ]);
      expect(result.removed).toEqual([".srp/knowledge/deepwiki-example-repo-stale.json"]);
      expect(NodeFS.existsSync(NodePath.join(root, ".srp", "knowledge", "manual-rule.json"))).toBe(
        true,
      );
      expect(
        NodeFS.existsSync(NodePath.join(root, ".srp", "knowledge", "deepwiki-manual.json")),
      ).toBe(true);

      const overview = readRecord(root, "deepwiki-example-repo-overview.json");
      expect(overview["id"]).toBe(
        "urn:srp:example.org:knowledge:example-repo/deepwiki-example-repo-overview",
      );
      expect(overview["generated_by"]).toBe("deepwiki-import");
      expect(overview["x-refs"]).toEqual(["urn:srp:example.org:contract:fixture/contracts"]);
      expect(overview["provenance"]).toMatchObject({
        source: "deepwiki:example/repo",
        tool: "read_wiki_contents via Devin MCP",
        repository: "example/repo",
      });
      expect((overview["confidence"] as { value: number }).value).toBeLessThan(0.9);

      const index = readRecord(root, "deepwiki-index.json");
      expect(index["x-kind"]).toBe("deepwiki-index");
      expect(index["x-pages"]).toHaveLength(3);
      expect(validateSrp(root).ok).toBe(true);

      const search = searchKnowledge(root, "gateway widget");
      expect(search.hits[0]?.slug).toBe("deepwiki-example-repo-architecture");
      expect(search.hits[0]?.source).toBe("deepwiki:example/repo");
      expect(search.totalPages).toBeGreaterThanOrEqual(3);

      const context = buildAgentContext(root);
      expect(context.text).toContain("Imported documentation");
      expect(context.text).toContain("deepwiki-example-repo-overview");
      expect(context.text).toContain("srp.searchKnowledge");
      expect(context.text).not.toContain("UNIQUE_BODY_MARKER_OVERVIEW");
      expect(context.budget.usedBytes).toBeLessThanOrEqual(context.budget.maxBytes);
    }),
  );

  it.effect(
    "reimport replaces imported pages without duplicating or touching manual knowledge",
    () =>
      Effect.gen(function* () {
        const root = makeDeclaredRepo();
        yield* Effect.gen(function* () {
          const wiki = yield* DevinWiki.DevinWikiImport;
          yield* wiki.importWiki({ repositoryRoot: root, repoName: "example/repo" });
        }).pipe(Effect.provide(layerWiki([])));
        const second = yield* Effect.gen(function* () {
          const wiki = yield* DevinWiki.DevinWikiImport;
          return yield* wiki.importWiki({ repositoryRoot: root, repoName: "example/repo" });
        }).pipe(Effect.provide(layerWiki([], { contents: CONTENTS_V2 })));

        expect(second.removed).toContain(".srp/knowledge/deepwiki-example-repo-architecture.json");
        expect(
          NodeFS.existsSync(
            NodePath.join(root, ".srp", "knowledge", "deepwiki-example-repo-architecture.json"),
          ),
        ).toBe(false);
        const overview = readRecord(root, "deepwiki-example-repo-overview.json");
        expect((overview["definition"] as { description: string }).description).toContain(
          "Rewritten overview",
        );
        expect(
          NodeFS.existsSync(NodePath.join(root, ".srp", "knowledge", "deepwiki-manual.json")),
        ).toBe(true);
      }),
  );

  it.effect("accepts SSE transport and structuredContent results", () =>
    Effect.gen(function* () {
      const root = makeDeclaredRepo();
      const result = yield* Effect.gen(function* () {
        const wiki = yield* DevinWiki.DevinWikiImport;
        return yield* wiki.importWiki({ repositoryRoot: root, repoName: "example/repo" });
      }).pipe(Effect.provide(layerWiki([], { transport: "sse", structuredContents: true })));
      expect(result.written).toContain(".srp/knowledge/deepwiki-index.json");
    }),
  );

  it.effect("without a key sends nothing and writes nothing", () =>
    Effect.gen(function* () {
      const requests: Array<RecordedRequest> = [];
      const root = makeDeclaredRepo();
      const exit = yield* Effect.gen(function* () {
        const wiki = yield* DevinWiki.DevinWikiImport;
        return yield* Effect.exit(
          wiki.importWiki({ repositoryRoot: root, repoName: "example/repo" }),
        );
      }).pipe(
        Effect.provide(
          DevinWiki.layer({ apiKey: Redacted.make("") }).pipe(Layer.provide(mockMcp(requests))),
        ),
      );
      expect(exit._tag).toBe("Failure");
      expect(requests).toHaveLength(0);
      expect(
        NodeFS.existsSync(NodePath.join(root, ".srp", "knowledge", "deepwiki-index.json")),
      ).toBe(false);
    }),
  );

  it.effect("errors never echo the key", () =>
    Effect.gen(function* () {
      const root = makeDeclaredRepo();
      const exit = yield* Effect.gen(function* () {
        const wiki = yield* DevinWiki.DevinWikiImport;
        return yield* Effect.exit(
          wiki.importWiki({ repositoryRoot: root, repoName: "example/repo" }),
        );
      }).pipe(Effect.provide(layerWiki([], { failWithKey: true })));
      expect(exit._tag).toBe("Failure");
      if (exit._tag === "Failure") {
        expect(String(exit.cause)).not.toContain("cog_test-only");
      }
    }),
  );

  it.effect("auto-update check rewrites only changed pages and records the diff", () =>
    Effect.gen(function* () {
      const root = makeDeclaredRepo();
      const registryPath = NodePath.join(root, "registry.json");
      const layerWith = (contents: string) =>
        DevinWiki.layer({
          apiKey: Redacted.make("cog_test-only"),
          organizationId: "org-test123",
          registryPath,
          autoUpdate: { enabled: true, intervalMinutes: 30 },
        }).pipe(Layer.provide(mockMcp([], { contents })));
      const run = <A, E>(
        effect: Effect.Effect<A, E, DevinWiki.DevinWikiImport>,
        contents: string,
      ) => effect.pipe(Effect.provide(layerWith(contents)));

      yield* run(
        Effect.gen(function* () {
          const wiki = yield* DevinWiki.DevinWikiImport;
          yield* wiki.importWiki({ repositoryRoot: root, repoName: "example/repo" });
        }),
        CONTENTS_V1,
      );
      const status = yield* run(
        Effect.gen(function* () {
          const wiki = yield* DevinWiki.DevinWikiImport;
          return yield* wiki.wikiImportStatus(root);
        }),
        CONTENTS_V1,
      );
      expect(status.repoName).toBe("example/repo");
      expect(status.autoUpdate).toEqual({ enabled: true, intervalMinutes: 30 });
      expect(status.lastChange?.added).toContain("deepwiki-example-repo-overview");
      expect(status.lastCheckedAt).toBeDefined();

      const overviewBefore = NodeFS.readFileSync(
        NodePath.join(root, ".srp", "knowledge", "deepwiki-example-repo-overview.json"),
        "utf8",
      );
      const unchanged = yield* run(
        Effect.gen(function* () {
          const wiki = yield* DevinWiki.DevinWikiImport;
          return yield* wiki.checkWikiUpdate(root);
        }),
        CONTENTS_V1,
      );
      expect(unchanged.changed).toBe(false);
      expect(
        NodeFS.readFileSync(
          NodePath.join(root, ".srp", "knowledge", "deepwiki-example-repo-overview.json"),
          "utf8",
        ),
      ).toBe(overviewBefore);

      const changed = yield* run(
        Effect.gen(function* () {
          const wiki = yield* DevinWiki.DevinWikiImport;
          return yield* wiki.checkWikiUpdate(root);
        }),
        CONTENTS_V2,
      );
      expect(changed.changed).toBe(true);
      expect(changed.lastChange?.changed).toContain("deepwiki-example-repo-overview");
      expect(changed.lastChange?.removed).toContain("deepwiki-example-repo-architecture");
      expect(
        NodeFS.existsSync(
          NodePath.join(root, ".srp", "knowledge", "deepwiki-example-repo-architecture.json"),
        ),
      ).toBe(false);
      const index = readRecord(root, "deepwiki-index.json");
      const pages = index["x-pages"] as Array<{ slug: string; hash: string }>;
      expect(pages.every((page) => page.hash.length === 64)).toBe(true);
    }),
  );

  it.effect("failed check keeps the last good version and records the error", () =>
    Effect.gen(function* () {
      const root = makeDeclaredRepo();
      const registryPath = NodePath.join(root, "registry.json");
      yield* Effect.gen(function* () {
        const wiki = yield* DevinWiki.DevinWikiImport;
        yield* wiki.importWiki({ repositoryRoot: root, repoName: "example/repo" });
      }).pipe(
        Effect.provide(
          DevinWiki.layer({
            apiKey: Redacted.make("cog_test-only"),
            registryPath,
          }).pipe(Layer.provide(mockMcp([]))),
        ),
      );
      const overviewBefore = NodeFS.readFileSync(
        NodePath.join(root, ".srp", "knowledge", "deepwiki-example-repo-overview.json"),
        "utf8",
      );
      const failed = yield* Effect.gen(function* () {
        const wiki = yield* DevinWiki.DevinWikiImport;
        return yield* wiki.checkWikiUpdate(root);
      }).pipe(
        Effect.provide(
          DevinWiki.layer({
            apiKey: Redacted.make("cog_test-only"),
            registryPath,
          }).pipe(Layer.provide(mockMcp([], { failWithKey: true }))),
        ),
      );
      expect(failed.changed).toBe(false);
      expect(failed.lastError).toBeDefined();
      expect(failed.lastError).not.toContain("cog_test-only");
      expect(
        NodeFS.readFileSync(
          NodePath.join(root, ".srp", "knowledge", "deepwiki-example-repo-overview.json"),
          "utf8",
        ),
      ).toBe(overviewBefore);

      // No key: the check sends nothing at all.
      const requests: Array<RecordedRequest> = [];
      const noKey = yield* Effect.gen(function* () {
        const wiki = yield* DevinWiki.DevinWikiImport;
        return yield* wiki.checkWikiUpdate(root);
      }).pipe(
        Effect.provide(
          DevinWiki.layer({ apiKey: Redacted.make(""), registryPath }).pipe(
            Layer.provide(mockMcp(requests)),
          ),
        ),
      );
      expect(noKey.changed).toBe(false);
      expect(requests).toHaveLength(0);
    }),
  );

  it("overflow becomes a formal unknown, never a silent drop", () => {
    const root = makeDeclaredRepo();
    const files = DevinWiki.buildDeepWikiKnowledgeFiles({
      repositoryRoot: root,
      repoName: "example/repo",
      importedAt: "2026-12-30T00:00:00.000Z",
      structureText: STRUCTURE,
      contentsText: CONTENTS_V1,
      caps: { maxRecords: 1 },
    });
    const overflow = files.find((file) => file.path.includes("overflow"));
    expect(overflow).toBeDefined();
    const record = JSON.parse(overflow?.content ?? "{}") as Record<string, unknown>;
    expect(record["type"]).toBe("formal-unknown");
    expect(record["x-omitted"]).toEqual(expect.arrayContaining(["Overview", "Architecture"]));
    const index = files.find((file) => file.path.endsWith("deepwiki-index.json"));
    expect(JSON.parse(index?.content ?? "{}")["x-omitted"]).toBeDefined();
  });
});
