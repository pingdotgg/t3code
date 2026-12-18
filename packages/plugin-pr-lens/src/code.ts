import type {
  PullRequestCodePosition,
  PullRequestRead,
  PullRequestCodeViewProps,
  PullRequestRevisionFile,
} from "@t3tools/pr-review-plugin-api";
import * as Schema from "effect/Schema";

const positive = Schema.Int.check(Schema.isGreaterThan(0));
const count = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0));
const name = Schema.String.check(Schema.isBetweenLength(1, 512));
const text = Schema.String.check(Schema.isBetweenLength(1, 2048));
const path = Schema.String.check(
  Schema.isBetweenLength(1, 2048),
  Schema.makeFilter(
    (value) =>
      !/[\\:\x00-\x1f]/.test(value) &&
      value
        .split("/")
        .every(
          (part) => part !== "" && part !== "." && part !== ".." && part.toLowerCase() !== ".git",
        ),
  ),
);
const rows = <S extends Schema.Constraint>(item: S, maximum = 200) =>
  Schema.Array(item).check(Schema.isMaxLength(maximum));
const limit = Schema.optionalKey(positive.check(Schema.isLessThanOrEqualTo(200)));
const depth = Schema.optionalKey(positive.check(Schema.isLessThanOrEqualTo(4)));
const pathDepth = positive.check(Schema.isLessThanOrEqualTo(8));
const selector = Schema.Struct({
  name,
  filePath: Schema.optionalKey(path),
  line: Schema.optionalKey(positive),
});
const range = Schema.Struct({ start: positive, end: positive }).check(
  Schema.makeFilter((value) => value.start <= value.end),
);

// The project index and scoped code-query operation use the same query shapes.
const querySchema = Schema.Union([
  Schema.Struct({ operation: Schema.Literals(["status", "freshness"]) }),
  Schema.Struct({ operation: Schema.Literal("search"), text, limit }),
  Schema.Struct({
    operation: Schema.Literal("symbols"),
    name: Schema.optionalKey(name),
    filePath: Schema.optionalKey(path),
    limit,
  }).check(Schema.makeFilter((query) => query.name !== undefined || query.filePath !== undefined)),
  Schema.Struct({
    operation: Schema.Literals(["callers", "callees", "impact", "tests"]),
    symbol: selector,
    depth,
    limit,
  }),
  Schema.Struct({ operation: Schema.Literal("references"), symbol: selector, limit }),
  Schema.Struct({
    operation: Schema.Literal("dependencies"),
    filePath: path,
    direction: Schema.Literals(["imports", "imported-by"]),
    limit,
  }),
  Schema.Struct({
    operation: Schema.Literal("affected"),
    filePath: path,
    lineRanges: Schema.optionalKey(rows(range)),
    limit,
  }),
  Schema.Struct({
    operation: Schema.Literal("path"),
    from: selector,
    to: selector,
    depth: Schema.optionalKey(pathDepth),
  }),
]);
export type CodeQuery = typeof querySchema.Type;

const symbolSchema = Schema.Struct({
  id: text,
  name,
  qualifiedName: text,
  kind: name,
  language: name,
  path,
  startLine: positive,
  endLine: positive,
  startColumn: count,
  endColumn: count,
  signature: Schema.NullOr(Schema.String.check(Schema.isMaxLength(2048))),
  isExported: Schema.Boolean,
}).check(Schema.makeFilter((node) => node.startLine <= node.endLine));
const edgeSchema = Schema.Struct({
  source: text,
  target: text,
  kind: name,
  confidence: Schema.NullOr(Schema.Finite),
  resolvedBy: Schema.NullOr(name),
  provenance: Schema.NullOr(Schema.Literals(["tree-sitter", "scip", "heuristic"])),
  evidenceGrade: Schema.Literals(["compiler-indexed", "static-candidate", "heuristic-candidate"]),
  line: Schema.NullOr(positive),
  column: Schema.NullOr(count),
  referenceName: Schema.NullOr(name),
  candidateTargets: rows(text, 20),
});
const commit = Schema.NullOr(Schema.String.check(Schema.isPattern(/^[a-f0-9]{7,64}$/)));
const digest = Schema.String.check(Schema.isPattern(/^[a-f0-9]{64}$/));
const resultSchema = Schema.Struct({
  operation: Schema.Union(querySchema.members.map((query) => query.fields.operation)),
  checkoutPath: Schema.String.check(Schema.isBetweenLength(1, 4096)),
  matches: rows(
    Schema.Struct({ symbol: symbolSchema, score: Schema.Finite, highlights: rows(text, 16) }),
  ),
  nodes: rows(symbolSchema),
  edges: rows(edgeSchema),
  files: rows(Schema.Struct({ path })),
  unresolvedReferences: rows(
    Schema.Struct({
      from: text,
      name,
      kind: name,
      filePath: path,
      language: Schema.NullOr(name),
      line: positive,
      column: count,
      candidates: rows(text, 20),
    }),
  ),
  selection: Schema.Struct({
    state: Schema.Literals(["not-required", "matched", "ambiguous", "not-found"]),
    candidates: rows(symbolSchema),
  }),
  sourceDigests: rows(Schema.Struct({ path, digest, verified: Schema.Boolean }), 50),
  stats: Schema.NullOr(
    Schema.Struct({ nodes: count, edges: count, files: count, lastUpdated: count }),
  ),
  coverage: Schema.Struct({
    state: Schema.Literals(["complete", "partial", "stale", "unavailable"]),
    catalogRevision: text,
    relationSemantics: Schema.Literal("static-candidates"),
    columnEncoding: Schema.Literal("utf16-code-units"),
    languages: rows(name, 64),
    indexedLanguages: Schema.optionalKey(rows(name, 64)),
    filesListed: count,
    filesIndexed: count,
    filesSkipped: count,
    filesUnsupported: count,
    filesFailed: count,
    pendingReferences: count,
    resultLimitReached: Schema.Boolean,
    limitations: rows(text, 16),
  }),
  index: Schema.Struct({
    state: Schema.Literals(["ready", "partial", "stale", "unindexed", "indexing"]),
    indexedCommit: commit,
    headCommit: commit,
    generation: count,
    indexedAt: Schema.NullOr(count),
    changedFiles: count,
    changedPaths: rows(path, 20),
    refresh: Schema.optionalKey(Schema.Literals(["building", "failed"])),
  }),
  symbolGroups: Schema.optionalKey(
    rows(Schema.Struct({ symbol: text, callers: rows(text), tests: rows(text) }), 20),
  ),
  pathSearch: Schema.optionalKey(
    Schema.Struct({
      found: Schema.Boolean,
      maxDepth: pathDepth,
      visitedSymbols: count,
      walkTruncated: Schema.Boolean,
      unresolvedEndpoint: Schema.NullOr(Schema.Literals(["from", "to"])),
    }),
  ),
}).check(
  Schema.makeFilter((result) => {
    const ids = new Set(result.nodes.map((node) => node.id));
    return (
      (result.operation === "path") === (result.pathSearch !== undefined) &&
      ids.size === result.nodes.length &&
      result.edges.every((edge) => ids.has(edge.source) && ids.has(edge.target)) &&
      new Set(result.sourceDigests.map((source) => source.path)).size ===
        result.sourceDigests.length
    );
  }),
);

export type CodeResult = typeof resultSchema.Type;
export type CodeNode = CodeResult["nodes"][number];
export type CodeFeatureContext = NonNullable<PullRequestCodeViewProps["featureContext"]>;
export type CodeClient = PullRequestRead;

const decodeResult = Schema.decodeUnknownSync(resultSchema, { onExcessProperty: "error" });
const decodeQuery = Schema.decodeUnknownSync(querySchema, { onExcessProperty: "error" });

export interface CodeProvider {
  readonly key: string;
  readonly client: CodeClient;
}

export function findCodeProvider(
  context: CodeFeatureContext | undefined,
  projectCode?: CodeClient,
):
  | { readonly status: "available"; readonly provider: CodeProvider }
  | { readonly status: "unavailable" | "incompatible" } {
  const candidates =
    context?.operations.filter(
      (entry) => entry.pluginId === "tracedecay/workspace" && entry.localId === "code-query",
    ) ?? [];
  if (candidates.length === 0) {
    return projectCode
      ? {
          status: "available",
          provider: { key: JSON.stringify(["project", context?.scope]), client: projectCode },
        }
      : { status: "unavailable" };
  }
  const candidate = candidates[0];
  if (
    candidates.length !== 1 ||
    !candidate ||
    candidate.version !== "1" ||
    candidate.hostApiVersion !== "1" ||
    candidate.scope !== "thread" ||
    candidate.access !== "read"
  )
    return { status: "incompatible" };
  return {
    status: "available",
    provider: {
      client: candidate.read,
      key: JSON.stringify([
        context?.scope,
        candidate.pluginId,
        candidate.releaseId,
        candidate.version,
      ]),
    },
  };
}

export interface CodeReadReady {
  readonly status: "ready";
  readonly providerKey: string;
  readonly result: CodeResult;
}
export type CodeReadResult =
  | CodeReadReady
  | {
      readonly status:
        | "stale"
        | "unindexed"
        | "denied"
        | "unavailable"
        | "incompatible"
        | "cancelled"
        | "invalid";
    };

export function decodeCodeResult(value: unknown): CodeResult | undefined {
  try {
    return decodeResult(value);
  } catch {
    return undefined;
  }
}

function isCurrentIndex(result: CodeResult) {
  return (
    (result.index.state === "ready" || result.index.state === "partial") &&
    (result.coverage.state === "complete" || result.coverage.state === "partial")
  );
}

function sameCodeGeneration(left: CodeResult, right: CodeResult): boolean {
  if (
    !isCurrentIndex(left) ||
    !isCurrentIndex(right) ||
    left.checkoutPath !== right.checkoutPath ||
    left.index.generation !== right.index.generation ||
    left.index.indexedCommit !== right.index.indexedCommit ||
    left.index.headCommit !== right.index.headCommit ||
    left.index.indexedAt !== right.index.indexedAt ||
    left.coverage.catalogRevision !== right.coverage.catalogRevision
  )
    return false;
  const sources = new Map(left.sourceDigests.map((source) => [source.path, source]));
  return right.sourceDigests.every((source) => {
    const previous = sources.get(source.path);
    return (
      !previous || (previous.digest === source.digest && previous.verified === source.verified)
    );
  });
}

export async function readCode(
  provider: CodeProvider,
  query: CodeQuery,
  options: {
    readonly signal: AbortSignal;
    readonly baseline?: CodeReadReady;
  },
): Promise<CodeReadResult> {
  const { signal, baseline } = options;
  if (signal.aborted) return { status: "cancelled" };
  if (baseline && baseline.providerKey !== provider.key) return { status: "stale" };
  try {
    decodeQuery(query);
  } catch {
    return { status: "invalid" };
  }
  try {
    const reply = await provider.client(query, signal);
    if (signal.aborted) return { status: "cancelled" };
    if (!reply.ok)
      return {
        status:
          reply.code === "forbidden"
            ? "denied"
            : reply.code === "cancelled"
              ? "cancelled"
              : reply.code === "incompatible"
                ? "incompatible"
                : "unavailable",
      };
    const result = decodeCodeResult(reply.value);
    if (!result || result.operation !== query.operation) return { status: "invalid" };
    if (result.index.state === "unindexed" || result.index.state === "indexing")
      return { status: "unindexed" };
    if (!isCurrentIndex(result) || (baseline && !sameCodeGeneration(baseline.result, result)))
      return { status: "stale" };
    return { status: "ready", providerKey: provider.key, result };
  } catch {
    return { status: signal.aborted ? "cancelled" : "unavailable" };
  }
}

export async function readSelectedCode(
  provider: CodeProvider,
  query: CodeQuery,
  options: {
    readonly signal: AbortSignal;
    readonly review?: {
      readonly revision: string | null;
      readonly lineRanges: NonNullable<Extract<CodeQuery, { operation: "affected" }>["lineRanges"]>;
      readonly readFile: NonNullable<PullRequestCodeViewProps["readRevisionFile"]>;
    };
  },
): Promise<CodeReadResult> {
  const { signal, review } = options;
  let selected = await readCode(provider, query, { signal });
  if (selected.status !== "ready") return selected;
  if (
    query.operation === "symbols" &&
    query.filePath &&
    review?.revision &&
    review.lineRanges.length > 0 &&
    review.lineRanges.length <= 200
  ) {
    let reviewedDigest: string | undefined;
    try {
      const file = await review.readFile(query.filePath);
      if (file.status === "ok" && file.revision?.toLowerCase() === review.revision.toLowerCase())
        reviewedDigest = await sourceDigest(file.text);
    } catch {
      // An unavailable review source leaves the live file-symbol view usable.
    }
    if (signal.aborted) return { status: "cancelled" };
    if (reviewedDigest && hasVerifiedSource(selected.result, query.filePath, reviewedDigest)) {
      const affected = await readCode(
        provider,
        {
          operation: "affected",
          filePath: query.filePath,
          lineRanges: review.lineRanges,
          ...(query.limit !== undefined && { limit: query.limit }),
        },
        { signal },
      );
      if (affected.status !== "ready") return affected;
      // The selector can rebuild a different sample. Its file bytes must still
      // match the review before those revision-relative ranges are displayed.
      if (!hasVerifiedSource(affected.result, query.filePath, reviewedDigest))
        return { status: "stale" };
      selected = affected;
    }
  }
  const checked = await readCode(
    provider,
    { operation: "freshness" },
    { signal, baseline: selected },
  );
  return checked.status === "ready" ? selected : checked;
}

export function codeRevision(
  result: CodeResult,
  reviewRevision: string | null,
): "same-commit" | "different-commit" | "unknown" {
  if (
    !reviewRevision ||
    !result.index.indexedCommit ||
    !result.index.headCommit ||
    !isCurrentIndex(result)
  )
    return "unknown";
  return result.index.indexedCommit === reviewRevision.toLowerCase() &&
    result.index.headCommit === reviewRevision.toLowerCase()
    ? "same-commit"
    : "different-commit";
}

export function codeNeighborhood(
  result: CodeResult,
  focusIds: readonly string[],
  options: {
    readonly direction: "incoming" | "outgoing" | "both";
    readonly depth: 1 | 2 | 3 | 4;
    readonly kinds?: readonly string[];
  },
) {
  const available = new Set(result.nodes.map((node) => node.id));
  const depths = new Map<string, number>(
    focusIds.filter((id) => available.has(id)).map((id) => [id, 0]),
  );
  const kinds = options.kinds && new Set(options.kinds);
  const edges = result.edges.filter((edge) => !kinds || kinds.has(edge.kind));
  const adjacent = new Map<string, Set<string>>();
  const connect = (from: string, to: string) => {
    const neighbors = adjacent.get(from) ?? new Set<string>();
    neighbors.add(to);
    adjacent.set(from, neighbors);
  };
  for (const edge of edges) {
    if (options.direction !== "incoming") connect(edge.source, edge.target);
    if (options.direction !== "outgoing") connect(edge.target, edge.source);
  }
  let frontier = [...depths.keys()];
  for (let distance = 1; distance <= options.depth && frontier.length > 0; distance++) {
    const next: string[] = [];
    for (const id of frontier)
      for (const neighbor of adjacent.get(id) ?? []) {
        if (!depths.has(neighbor) && available.has(neighbor)) {
          depths.set(neighbor, distance);
          next.push(neighbor);
        }
      }
    frontier = next;
  }
  return {
    nodes: result.nodes.filter((node) => depths.has(node.id)),
    edges: edges.filter((edge) => depths.has(edge.source) && depths.has(edge.target)),
    depthById: depths as ReadonlyMap<string, number>,
    truncated:
      result.coverage.resultLimitReached ||
      [...depths.keys()].some((id) =>
        [...(adjacent.get(id) ?? [])].some((neighbor) => !depths.has(neighbor)),
      ),
  };
}

function hasVerifiedSource(result: CodeResult, path: string, digest: string): boolean {
  return result.sourceDigests.some(
    (source) => source.path === path && source.verified && source.digest === digest,
  );
}

async function sourceDigest(text: string): Promise<string | undefined> {
  const subtle = globalThis.crypto?.subtle;
  if (!subtle) return undefined;
  const bytes = await subtle.digest("SHA-256", new TextEncoder().encode(text));
  return Array.from(new Uint8Array(bytes), (byte) => byte.toString(16).padStart(2, "0")).join("");
}

export async function codeSourcePosition(
  result: CodeResult,
  node: CodeNode,
  file: PullRequestRevisionFile,
): Promise<PullRequestCodePosition | undefined> {
  if (
    file.status !== "ok" ||
    !file.revision ||
    !isCurrentIndex(result) ||
    node.startLine > file.text.split(/\r\n|\r|\n/).length ||
    !result.nodes.some(
      (candidate) =>
        candidate.id === node.id &&
        candidate.path === node.path &&
        candidate.startLine === node.startLine,
    )
  )
    return undefined;
  const source = result.sourceDigests.find(
    (candidate) => candidate.path === node.path && candidate.verified,
  );
  if (!source) return undefined;
  const actual = await sourceDigest(file.text);
  return actual === source.digest ? { side: "right", line: node.startLine } : undefined;
}
