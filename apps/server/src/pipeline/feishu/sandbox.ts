import type { ProjectId } from "@t3tools/contracts/baseSchemas";
import type { FeishuInbound } from "@t3tools/contracts/pipelineFeishuProtocol";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import { crystalBody } from "@t3tools/shared/crystalChecklist";
import { replaceReferenceTokens } from "@t3tools/shared/pipelineReferences";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as SqlClient from "effect/sql/SqlClient";
import type * as SqlError from "effect/sql/SqlError";

import * as Projects from "../../orchestration-v2/ProjectStore.ts";
import { crystalColumns, decodeCrystal } from "../crystal/rows.ts";

const readable = (value: string) =>
  replaceReferenceTokens(value).replace(/(?:pipeline|alma):\/\/crystal\/[\w%-]+/gi, "结晶");
interface Excerpt {
  readonly source: string;
  readonly text: string;
  readonly score: number;
}

// Optional text-only synthesis gets evidence values, with no runtime, tools, or workspace handle.
export class FeishuTextSynthesis extends Context.Service<
  FeishuTextSynthesis,
  (input: {
    readonly question: string;
    readonly excerpts: readonly Pick<Excerpt, "source" | "text">[];
  }) => Effect.Effect<string | null>
>()("t3/pipeline/feishu/sandbox/FeishuTextSynthesis") {}

export class FeishuSandbox extends Context.Service<
  FeishuSandbox,
  {
    readonly answer: (
      projectId: ProjectId,
      item: FeishuInbound,
    ) => Effect.Effect<string, SqlError.SqlError | Projects.ProjectStoreV2Error>;
  }
>()("t3/pipeline/feishu/sandbox/FeishuSandbox") {}

const common = new Set([
  "about",
  "are",
  "can",
  "could",
  "does",
  "from",
  "have",
  "how",
  "please",
  "the",
  "there",
  "this",
  "what",
  "when",
  "where",
  "which",
  "why",
  "with",
  "would",
  "you",
  "your",
  "什么",
  "哪里",
  "哪个",
  "怎么",
  "如何",
  "是否",
  "可以",
  "请问",
  "一下",
  "这个",
  "里面",
]);
const excludedName =
  /^(?:node_modules|vendor|build|dist|coverage|target|fixtures|snapshots|tmp|private|keyrings?)$|(?:^|[_.-])(?:secrets?|credentials?|passwords?|tokens?|env|keychains?|keyrings?|keystores?|id_rsa|id_ed25519|kubeconfig)(?:$|[_.-])/i;
const sourceFile =
  /\.(?:tsx?|jsx?|mjs|cjs|mts|cts|mdx?|txt|py|rs|go|java|kt|swift|rb|php|cs|cpp|h|sql|vue|svelte)$/i;
const sensitiveLine =
  /(?:\b(?:api[_-]?key|secret|password|token|authorization)\b\s*[:=]|-----BEGIN .*PRIVATE KEY-----|https?:\/\/[^\s/@]+:[^\s/@]+@|\b(?:sk-(?:proj-)?[\w-]{16,}|gh[pousr]_[a-z0-9]{20,}|AKIA[A-Z0-9]{16})\b)/i;

function bigramTerms(word: string) {
  const characters = Array.from(word);
  return characters.slice(1).map((character, index) => characters[index] + character);
}

function terms(question: string) {
  const pieces =
    question
      .slice(0, 1800)
      .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
      .toLowerCase()
      .match(/\p{Script=Han}+|[\p{L}\p{N}]{3,}/gu) ?? [];
  const words = pieces.flatMap((piece) =>
    /^\p{Script=Han}{3,}$/u.test(piece) ? bigramTerms(piece) : [piece],
  );
  return [...new Set(words.filter((word) => !common.has(word)))].slice(0, 32);
}

function score(text: string, words: readonly string[]) {
  const normalized = text.toLowerCase();
  return words.reduce((count, word) => count + Number(normalized.includes(word)), 0);
}

function excerpt(
  source: string,
  body: string,
  words: readonly string[],
  weight = 0,
): Excerpt | null {
  let best = "";
  let rank = 0;
  for (const line of body.split("\n")) {
    if (sensitiveLine.test(line)) continue;
    const match = score(line, words);
    if (match <= rank) continue;
    best = line.trim().slice(0, 400);
    rank = match;
  }
  const titleRank = score(source, words);
  if (rank === 0 && titleRank > 0) {
    best =
      body
        .split("\n")
        .find((line) => line.trim() && !sensitiveLine.test(line))
        ?.trim()
        .slice(0, 400) ?? "";
  }
  return best ? { source, text: best, score: 2 * rank + titleRank + weight } : null;
}

const sourceDecoder = new TextDecoder("utf-8", { fatal: true });

function decodeSource(bytes: Uint8Array) {
  try {
    return sourceDecoder.decode(bytes);
  } catch {
    return null;
  }
}

const permittedName = (name: string) => !name.startsWith(".") && !excludedName.test(name);

const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const projects = yield* Projects.ProjectStoreV2;
  const model = yield* Effect.serviceOption(FeishuTextSynthesis);

  const knowledge = Effect.fn("FeishuSandbox.knowledge")(function* (
    projectId: ProjectId,
    words: readonly string[],
  ) {
    const crystals = yield* sql`
      SELECT ${crystalColumns(sql)} FROM pipeline_crystals
      WHERE stage = 'formal' ORDER BY updated_at DESC LIMIT 150
    `.pipe(NodeSqliteClient.readOnly);
    const reviews = yield* sql<{ source: string; text: string }>`
      SELECT r.title AS source, (
        SELECT group_concat(json_extract(s.value, '$.name'), char(10))
        FROM json_each(r.version_json, '$.version.slices') s
      ) AS text
      FROM pipeline_reading_paths r
      WHERE r.project_id = ${projectId}
      ORDER BY r.updated_at DESC LIMIT 80
    `.pipe(NodeSqliteClient.readOnly);
    const guides = yield* sql<{ source: string; text: string }>`
      SELECT g.repository || '#' || g.number AS source, (
        SELECT group_concat(json_extract(s.value, '$.title') || ': ' || json_extract(s.value, '$.summary'), char(10))
        FROM json_each(g.guide_json, '$.stops') s
      ) AS text
      FROM pull_request_review_guides g
      WHERE EXISTS (
        SELECT 1 FROM orchestration_v2_projection_threads t, json_each(t.payload_json, '$.pullRequests') pr
        WHERE t.project_id = ${projectId} AND t.deleted_at IS NULL
          AND json_extract(pr.value, '$.host') = g.host
          AND json_extract(pr.value, '$.repository') = g.repository
          AND json_extract(pr.value, '$.number') = g.number
      ) OR EXISTS (
        SELECT 1 FROM pipeline_reading_paths r
        WHERE r.project_id = ${projectId} AND g.host = 'github.com'
          AND r.kind = 'pr' AND r.repo_slug = g.repository AND r.pull_number = g.number
      )
      ORDER BY json_extract(g.guide_json, '$.generatedAt') DESC LIMIT 60
    `.pipe(NodeSqliteClient.readOnly);
    return [
      ...crystals.map(decodeCrystal).map((crystal) => ({
        source: `结晶「${crystal.name}」`,
        text: crystalBody(crystal),
        weight: 3,
      })),
      ...[...reviews, ...guides].map(({ source, text }) => ({
        source,
        text: text ?? "",
        weight: 2,
      })),
    ].flatMap(({ source, text, weight }) => {
      const found = excerpt(source, text, words, weight);
      return found ? [found] : [];
    });
  });

  const scan = Effect.fn("FeishuSandbox.scan")(function* (
    folder: { readonly name: string; readonly path: string },
    words: readonly string[],
    roots: ReadonlySet<string>,
  ) {
    const root = folder.path;
    const directories = [root];
    const found: Excerpt[] = [];
    let inspected = 0;
    for (let index = 0; index < directories.length && inspected < 160; index++) {
      const dir = directories[index]!;
      const resolved = yield* fs.realPath(dir).pipe(Effect.option);
      if (Option.isNone(resolved) || resolved.value !== dir) continue;
      const entries = yield* fs.readDirectory(dir).pipe(Effect.orElseSucceed((): string[] => []));
      for (const name of entries.sort(
        (a, b) => score(b, words) - score(a, words) || a.localeCompare(b),
      )) {
        if (inspected >= 160) break;
        if (!permittedName(name)) continue;
        const file = path.join(dir, name);
        if (roots.has(file)) continue;
        const stats = yield* fs.lstat(file).pipe(Effect.option);
        if (Option.isNone(stats)) continue;
        if (stats.value.type === "Directory" && directories.length < 48) directories.push(file);
        if (stats.value.type !== "File" || !sourceFile.test(name) || stats.value.size > 128_000n)
          continue;
        inspected++;
        const bytes = yield* fs.open(file, { flag: "r", noFollow: true }).pipe(
          Effect.flatMap((handle) => handle.readAlloc(24_000)),
          Effect.scoped,
          Effect.orElseSucceed(() => Option.none()),
        );
        if (Option.isNone(bytes) || bytes.value.includes(0)) continue;
        const text = decodeSource(bytes.value);
        if (text === null) continue;
        const label = `${folder.name}/${path.relative(root, file)}`;
        const match = excerpt(label, text, words);
        if (match) found.push(match);
      }
    }
    return found;
  });

  const answer = Effect.fn("FeishuSandbox.answer")(function* (
    projectId: ProjectId,
    item: FeishuInbound,
  ) {
    const chinese = !item.text || /\p{Script=Han}/u.test(item.text);
    const fallback = chinese
      ? "在目标项目的正式结晶、已保存的评审和源码中未找到相关依据。请补充页面、功能名或报错文本。"
      : "I found no matching evidence in this project's formal Crystals, saved reviews, or source. Please share the page, feature name, or error text.";
    const words = terms(item.text);
    if (words.length === 0) return fallback;
    const project = yield* projects.get(projectId);
    if (Option.isNone(project)) return fallback;
    const projectRoot = project.value.workspaceRoot;
    const roots = [
      { name: path.basename(projectRoot), path: projectRoot },
      ...project.value.trackedFolders,
    ];
    const workspaceEvidence = Effect.gen(function* () {
      const resolved = yield* Effect.forEach(
        roots,
        (folder) =>
          fs.realPath(folder.path).pipe(
            Effect.map((canonical) => ({ ...folder, path: canonical })),
            Effect.option,
          ),
        { concurrency: 3 },
      );
      const unique = new Map(
        resolved.flatMap((folder) =>
          Option.isSome(folder) && permittedName(path.basename(folder.value.path))
            ? [[folder.value.path, folder.value] as const]
            : [],
        ),
      );
      const paths = new Set(unique.keys());
      return yield* Effect.forEach(unique.values(), (root) => scan(root, words, paths), {
        concurrency: 3,
      });
    });
    const [saved, workspace] = yield* Effect.all(
      [knowledge(projectId, words), workspaceEvidence.pipe(Effect.timeoutOption("5 seconds"))],
      { concurrency: 2 },
    );
    const excerpts = [...saved, ...Option.getOrElse(workspace, () => []).flat()]
      .sort((left, right) => right.score - left.score || left.source.localeCompare(right.source))
      .slice(0, 4);
    if (excerpts.length === 0) return fallback;
    const evidence = excerpts.map(({ source, text }) => ({
      source: readable(source),
      text: readable(text),
    }));
    if (Option.isSome(model)) {
      const answer = yield* model
        .value({ question: item.text, excerpts: evidence })
        .pipe(Effect.timeoutOption("4 seconds"));
      if (Option.isSome(answer) && answer.value?.trim())
        return readable(answer.value.trim()).slice(0, 8000);
    }
    return [
      chinese ? "找到以下相关依据" : "I found these relevant sources",
      ...evidence.map(({ source, text }) => `• ${source}\n  ${text}`),
    ].join("\n");
  });
  return FeishuSandbox.of({ answer });
});

export const layer = Layer.effect(FeishuSandbox, make);
