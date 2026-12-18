import { mepAccountFromConfig } from "../shared/definition.ts";
import {
  RequirementIssueError,
  type Issue,
  type IssueOption,
  type IssueSource,
} from "@t3tools/contracts";
import * as Cache from "effect/Cache";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Equal from "effect/Equal";
import * as Exit from "effect/Exit";
import * as Hash from "effect/Hash";
import * as Schema from "effect/Schema";
import * as Host from "@t3tools/source-control-core/server/SourceControlHost";
import type * as Provider from "@t3tools/source-control-core/server/SourceControlProvider";

const Value = Schema.Union([Schema.String, Schema.Number]);
const Field = Schema.Struct({
  value: Schema.NullOr(Value),
  displayValue: Schema.NullOr(Schema.String),
  extra: Schema.optional(
    Schema.NullOr(Schema.Struct({ category: Schema.optional(Schema.String) })),
  ),
});
const Row = Schema.Struct({
  id: Field,
  name: Field,
  state: Field,
  type: Field,
  assigned: Schema.optional(Field),
  priority: Schema.optional(Field),
  createdAt: Schema.optional(Field),
  updatedAt: Schema.optional(Field),
  description: Schema.optional(Field),
  projectId: Schema.optional(Field),
});
const Options = Schema.Array(
  Schema.Struct({
    value: Value,
    displayValue: Schema.String,
    disabled: Schema.optional(Schema.Boolean),
    extra: Schema.optional(
      Schema.NullOr(Schema.Struct({ category: Schema.optional(Schema.String) })),
    ),
  }),
);
const MetadataField = Schema.Struct({
  id: Value,
  variable: Schema.String,
  name: Schema.String,
  type: Schema.String,
  required: Schema.Boolean,
  multiple: Schema.Boolean,
  canEdit: Schema.Boolean,
  scopes: Schema.Array(Schema.String),
  possibleValues: Schema.NullOr(Options),
});
const FieldMenus = Schema.Record(Schema.String, Schema.Array(MetadataField));
const decodeRows = Schema.decodeEffect(Schema.fromJsonString(Schema.Array(Row)));
const encodeAssignee = Schema.encodeSync(
  Schema.fromJsonString(
    Schema.Struct({
      field: Schema.String,
      type: Schema.String,
      valueList: Schema.Array(Schema.String),
      fieldType: Schema.String,
    }),
  ),
);
const encodeCacheKey = Schema.encodeSync(
  Schema.fromJsonString(Schema.Array(Schema.Union([Schema.String, Schema.Array(Schema.String)]))),
);

export function mepIssueJson(stdout: string): string {
  const start = stdout.search(/^[[{]/mu);
  return start < 0 ? "" : stdout.slice(start).trim();
}

export function mepSubtypeOptions(stdout: string): IssueOption[] {
  // ones2 1.0.56 exposes subtype filters only as numbered text rows.
  return [...stdout.matchAll(/^\s+\d+\.\s+(.+?)\s+\(value: ([1-9]\d*)\)\s*$/gmu)].map((match) => ({
    value: match[2]!,
    label: match[1]!.trim(),
  }));
}

export function mepRequiredFields(output: string): string[] {
  const block = /本次创建的必填字段清单：[\s\S]*?\n[─-]+\n([\s\S]*?)\n[─-]+/u.exec(output)?.[1];
  return block ? [...block.matchAll(/^\s*• (.+?)：/gmu)].map((match) => match[1]!) : [];
}

function validationFields(output: string) {
  return [...output.matchAll(/【(?:缺失必填|非法值)】「([^」]+)」([^\n]*)/gu)].map((match) => ({
    variable: match[1]!,
    message: `${match[1]}${match[2]}`,
  }));
}

const ANSI_ESCAPE = new RegExp("\\u001b\\[[0-9;]*[A-Za-z]", "gu");

function sanitizeMepStderr(stderr: string): string {
  return stderr
    .replace(ANSI_ESCAPE, "")
    .split(/\r?\n/u)
    .map((line) => line.trim())
    .filter((line) => line.length > 0 && !/^[-\\|/\u2800-\u28FF]\s*正在/u.test(line))
    .join(": ")
    .replace(
      /(?:access[_-]?token|refresh[_-]?token|ssoid|cookie|authorization|secret)\s*[=:]\s*\S+/giu,
      "[redacted]",
    );
}

function isTransientMepFailure(stderr: string): boolean {
  const summary = sanitizeMepStderr(stderr);
  if (
    /\[越权防护\]|工作项不存在|无权限|ones2\s+sso\s+login|自动登录失败|必须是正整数|\b40[134]\b/iu.test(
      summary,
    )
  )
    return false;
  return (
    summary.length === 0 ||
    /网络请求失败|fetch failed|未处理的错误|socket hang up|ECONNRESET|ECONNREFUSED|ETIMEDOUT|EAI_AGAIN|EPIPE|timed?\s*out|\b50[234]\b/iu.test(
      summary,
    )
  );
}

function mepFailureSummary(exitCode: number, stderr: string): string {
  const detail = sanitizeMepStderr(stderr).slice(0, 240);
  return detail
    ? `ones2 exited with code ${exitCode}: ${detail}`
    : `ones2 exited with code ${exitCode}`;
}

function fromRow(row: typeof Row.Type, scope: string): Issue {
  const type = String(row.type.value ?? "REQUIREMENT");
  const path = type === "DEVTASK" ? "devtask" : type === "DEFECT" ? "defect" : "requirement";
  const category = row.state.extra?.category;
  return {
    id: String(row.id.value),
    title: row.name.displayValue ?? "",
    state: row.state.displayValue ?? "",
    stateCategory:
      category === "TODO"
        ? "todo"
        : category === "DOING"
          ? "doing"
          : category === "DONE"
            ? "done"
            : "other",
    url: `https://mep.sankuai.com/app/ones/space/${scope}/workItem/${path}/detail/${row.id.value}`,
    type,
    assignees: row.assigned?.value
      ? [
          {
            value: String(row.assigned.value),
            label: row.assigned.displayValue ?? String(row.assigned.value),
          },
        ]
      : [],
    priority: row.priority?.displayValue ?? "",
    ...(row.createdAt?.value == null ? {} : { createdAt: String(row.createdAt.value) }),
    updatedAt: String(row.updatedAt?.value ?? ""),
  };
}

const METADATA_CACHE_TTL = Duration.minutes(5);
const VIEWER_CACHE_TTL = Duration.minutes(30);
const SEARCH_CACHE_TTL = Duration.seconds(30);
const SEARCH_CACHE_CAPACITY = 128;
const READ_TIMEOUT_MS = 60_000;
const WRITE_TIMEOUT_MS = 30_000;

class MepMetadataKey<Payload> {
  readonly key: string;
  readonly payload: Payload;
  constructor(key: string, payload: Payload) {
    this.key = key;
    this.payload = payload;
  }
  [Equal.symbol](that: unknown): boolean {
    return that instanceof MepMetadataKey && this.key === that.key;
  }
  [Hash.symbol](): number {
    return Hash.string(this.key);
  }
}

export const make = Effect.gen(function* () {
  const host = yield* Host.SourceControlHost;
  const execute = Effect.fn("MepIssueBoard.execute")(function* (
    cwd: string,
    args: ReadonlyArray<string>,
    write = false,
  ) {
    const writeCommand = write || args[0] === "workitem-create" || args[0] === "workitem-update";
    return yield* host.process
      .run({
        cwd,
        command: "ones2",
        operation: "issues",
        args,
        stdin: "",
        allowNonZeroExit: true,
        timeoutMs: writeCommand ? WRITE_TIMEOUT_MS : READ_TIMEOUT_MS,
        maxOutputBytes: 2_000_000,
        concurrency: { key: "mep-ones-cli", limit: 2 },
      })
      .pipe(
        Effect.mapError(
          (cause) =>
            new RequirementIssueError({
              operation: "mep",
              reason: write ? "outcome-unknown" : "unavailable",
              cause,
            }),
        ),
      );
  });
  const run = Effect.fn("MepIssueBoard.run")(function* (
    cwd: string,
    args: ReadonlyArray<string>,
    write = false,
  ) {
    for (let attempt = 0; ; attempt++) {
      const output = yield* execute(cwd, args, write);
      if (output.exitCode === 0) return output.stdout;
      const fields = validationFields(output.stderr);
      if (!write && attempt === 0 && fields.length === 0 && isTransientMepFailure(output.stderr))
        continue;
      return yield* new RequirementIssueError({
        operation: "mep",
        reason: fields.length ? "validation" : write ? "outcome-unknown" : "unavailable",
        fields,
        cause: new Error(mepFailureSummary(output.exitCode, output.stderr)),
      });
    }
  });
  const json = Effect.fn("MepIssueBoard.json")(function* <A>(
    cwd: string,
    args: ReadonlyArray<string>,
    schema: Schema.Codec<A, unknown, never, never>,
  ) {
    return yield* Schema.decodeEffect(Schema.fromJsonString(schema))(
      mepIssueJson(yield* run(cwd, args)),
    ).pipe(
      Effect.mapError(
        (cause) => new RequirementIssueError({ operation: "decode", reason: "unavailable", cause }),
      ),
    );
  });
  const options = Effect.fn("MepIssueBoard.options")(function* (
    cwd: string,
    scope: string,
    type: string,
    variable: string,
    issueType: string,
    extra: ReadonlyArray<string> = [],
  ) {
    const rows = yield* json(
      cwd,
      [
        "field-opt",
        "query",
        "--type",
        type,
        "--space",
        scope,
        "--issue-type",
        issueType,
        "--variable",
        variable,
        ...extra,
        "--json",
      ],
      Options,
    );
    return rows
      .filter((row) => !row.disabled)
      .map((row) => ({
        value: String(row.value),
        label: row.displayValue,
        ...(row.extra?.category ? { category: row.extra.category } : {}),
      }));
  });
  const subtypesCache = yield* Cache.makeWith(
    ({ payload }: MepMetadataKey<{ cwd: string; scope: string; type: string }>) =>
      run(payload.cwd, [
        "filter-options",
        "query",
        "--type",
        "subtype",
        "--space",
        payload.scope,
        "--workitem-types",
        payload.type,
      ]).pipe(Effect.map(mepSubtypeOptions)),
    {
      capacity: 64,
      timeToLive: (exit) => (Exit.isSuccess(exit) ? METADATA_CACHE_TTL : Duration.zero),
    },
  );
  const containerFieldsCache = yield* Cache.makeWith(
    ({ payload }: MepMetadataKey<{ cwd: string; scope: string; type: string }>) =>
      json(
        payload.cwd,
        ["container-fields", "--space", payload.scope, "--workitem-types", payload.type, "--json"],
        FieldMenus,
      ).pipe(Effect.map((menus) => Object.values(menus).flat())),
    {
      capacity: 64,
      timeToLive: (exit) => (Exit.isSuccess(exit) ? METADATA_CACHE_TTL : Duration.zero),
    },
  );
  const requiredFieldsCache = yield* Cache.makeWith(
    ({ payload }: MepMetadataKey<{ cwd: string; scope: string; type: string; subtype: string }>) =>
      Effect.gen(function* () {
        // An empty title makes ones2 --yes exit before writing, even when all other fields have defaults.
        const probe = yield* execute(payload.cwd, [
          "workitem-create",
          "--type",
          payload.type,
          "--project-id",
          payload.scope,
          "--subtype",
          payload.subtype,
          "--title",
          "",
          "--yes",
        ]);
        const required = mepRequiredFields(probe.stdout);
        if (probe.exitCode === 0 || !required.length || !/标题|无法创建/u.test(probe.stderr))
          return yield* new RequirementIssueError({ operation: "metadata", reason: "unavailable" });
        return required;
      }),
    {
      capacity: 128,
      timeToLive: (exit) => (Exit.isSuccess(exit) ? METADATA_CACHE_TTL : Duration.zero),
    },
  );
  const fieldOptionsCache = yield* Cache.makeWith(
    ({
      payload,
    }: MepMetadataKey<{
      cwd: string;
      scope: string;
      type: string;
      variable: string;
      issueType: string;
      extra: ReadonlyArray<string>;
    }>) =>
      options(
        payload.cwd,
        payload.scope,
        payload.type,
        payload.variable,
        payload.issueType,
        payload.extra,
      ),
    {
      capacity: 256,
      timeToLive: (exit) => (Exit.isSuccess(exit) ? METADATA_CACHE_TTL : Duration.zero),
    },
  );
  const cachedOptions = (
    cwd: string,
    scope: string,
    type: string,
    variable: string,
    issueType: string,
    extra: ReadonlyArray<string> = [],
    cacheTag?: string,
  ) =>
    Cache.get(
      fieldOptionsCache,
      new MepMetadataKey(
        encodeCacheKey([
          cwd,
          scope,
          type,
          variable,
          issueType,
          extra,
          ...(cacheTag === undefined ? [] : [cacheTag]),
        ]),
        {
          cwd,
          scope,
          type,
          variable,
          issueType,
          extra,
        },
      ),
    );
  const readRow = Effect.fn("MepIssueBoard.readRow")(function* ({
    source,
    cwd,
    id,
  }: {
    readonly source: IssueSource;
    readonly cwd: string;
    readonly id: string;
  }) {
    const row = yield* json(
      cwd,
      ["workitem-detail", "info", "--workitem", id, "--space", source.scope, "--json"],
      Row,
    );
    if (row.projectId?.value && String(row.projectId.value) !== source.scope)
      return yield* new RequirementIssueError({ operation: "read", reason: "invalid-target" });
    return row;
  });
  const read: NonNullable<Provider.SourceControlProvider["Service"]["issueBoard"]>["read"] =
    Effect.fn("MepIssueBoard.read")(function* ({ cwd, source, id, includeTransitions = true }) {
      const row = yield* readRow({ cwd, source, id });
      // Callers that only need the issue fields skip the extra workflow transition query.
      // Key transition options by the current state so state changes always refresh allowed targets.
      const transitions =
        includeTransitions === false
          ? []
          : yield* cachedOptions(
              cwd,
              source.scope,
              "component_state",
              "state",
              String(row.type.value),
              ["--workitem-id", id],
              String(row.state.value ?? ""),
            );
      return {
        ...fromRow(row, source.scope),
        body: row.description?.displayValue ?? "",
        bodyFormat: "html" as const,
        transitions,
      };
    });
  const viewerCache = yield* Cache.makeWith(
    (cwd: string) =>
      Effect.gen(function* () {
        const config = yield* run(cwd, ["config"]);
        const viewer = mepAccountFromConfig(config);
        if (!viewer)
          return yield* new RequirementIssueError({ operation: "viewer", reason: "unavailable" });
        return viewer;
      }),
    {
      capacity: 32,
      timeToLive: (exit) => (Exit.isSuccess(exit) ? VIEWER_CACHE_TTL : Duration.zero),
    },
  );
  const getViewer = Effect.fn("MepIssueBoard.getViewer")(function* (cwd: string) {
    return yield* Cache.get(viewerCache, cwd);
  });
  const searchUncached = Effect.fn("MepIssueBoard.searchUncached")(function* (input: {
    readonly cwd: string;
    readonly source: IssueSource;
    readonly assignee: string;
    readonly query: string;
    readonly page: number;
    readonly pageSize: number;
  }) {
    const { assignee, pageSize } = input;
    const id = /^#?([1-9]\d*)$/u.exec(input.query)?.[1];
    if (id) {
      if (input.page !== 1) return { issues: [], hasMore: false };
      const issue = yield* read({
        cwd: input.cwd,
        source: input.source,
        id,
        includeTransitions: false,
      });
      const matches =
        assignee === "all" ||
        (assignee === "unassigned"
          ? !issue.assignees.length
          : issue.assignees.some((person) => person.value === assignee));
      return { issues: matches ? [issue] : [], hasMore: false };
    }
    const args = [
      "space-filter",
      "--space",
      input.source.scope,
      "--type",
      "requirement,devtask,defect",
      "--page",
      String(input.page),
      "--page-size",
      String(pageSize),
      "--json",
    ];
    if (input.query) args.push("--name", input.query);
    if (assignee !== "all")
      args.push(
        "--cond",
        encodeAssignee({
          field: "assigned",
          type: assignee === "unassigned" ? "IS_NULL" : "TERMS",
          valueList: assignee === "unassigned" ? [] : [assignee],
          fieldType: "component_user",
        }),
      );
    const stdout = yield* run(input.cwd, args);
    const payload = mepIssueJson(stdout);
    if (!payload && /(?:^|\n)未找到匹配的工作项\s*$/u.test(stdout))
      return { issues: [], hasMore: false };
    const rows = yield* decodeRows(payload).pipe(
      Effect.mapError(
        (cause) => new RequirementIssueError({ operation: "search", reason: "unavailable", cause }),
      ),
    );
    return {
      issues: rows.map((row) => fromRow(row, input.source.scope)),
      hasMore: rows.length === pageSize,
    };
  });
  const searchCache = yield* Cache.makeWith(
    ({
      payload,
    }: MepMetadataKey<{
      readonly cwd: string;
      readonly source: IssueSource;
      readonly assignee: string;
      readonly query: string;
      readonly page: number;
      readonly pageSize: number;
    }>) => searchUncached(payload),
    {
      capacity: SEARCH_CACHE_CAPACITY,
      timeToLive: (exit) => (Exit.isSuccess(exit) ? SEARCH_CACHE_TTL : Duration.zero),
    },
  );
  type Board = NonNullable<Provider.SourceControlProvider["Service"]["issueBoard"]>;
  const board = {
    search: Effect.fn("MepIssueBoard.search")(function* (
      input: Parameters<Board["search"]>[0] & { pageSize?: number },
    ) {
      const assignee = input.assignee === "me" ? yield* getViewer(input.cwd) : input.assignee;
      const pageSize = input.pageSize ?? 20;
      const payload = {
        cwd: input.cwd,
        source: input.source,
        assignee,
        query: input.query,
        page: input.page,
        pageSize,
      };
      const key = encodeCacheKey([
        input.cwd,
        input.source.provider,
        input.source.scope,
        input.source.host,
        input.query,
        String(input.page),
        String(pageSize),
        assignee,
      ]);
      return yield* Cache.get(searchCache, new MepMetadataKey(key, payload));
    }),
    read,
    people: Effect.fn("MepIssueBoard.people")(function* ({ cwd, source, query }) {
      return yield* cachedOptions(cwd, source.scope, "component_user", "assigned", "REQUIREMENT", [
        "--keyword",
        query,
      ]);
    }),
    metadata: Effect.fn("MepIssueBoard.metadata")(function* (input) {
      const subtypes = yield* Cache.get(
        subtypesCache,
        new MepMetadataKey(encodeCacheKey([input.cwd, input.source.scope, input.type]), {
          cwd: input.cwd,
          scope: input.source.scope,
          type: input.type,
        }),
      );
      if (!input.subtype) return { subtypes, fields: [] };
      if (!subtypes.some((option) => option.value === input.subtype))
        return yield* new RequirementIssueError({
          operation: "metadata",
          reason: "validation",
          fields: [{ variable: "subtypeId", message: "Select a work item subtype." }],
        });
      const [required, allFields] = yield* Effect.all(
        [
          Cache.get(
            requiredFieldsCache,
            new MepMetadataKey(
              encodeCacheKey([input.cwd, input.source.scope, input.type, input.subtype]),
              {
                cwd: input.cwd,
                scope: input.source.scope,
                type: input.type,
                subtype: input.subtype,
              },
            ),
          ),
          Cache.get(
            containerFieldsCache,
            new MepMetadataKey(encodeCacheKey([input.cwd, input.source.scope, input.type]), {
              cwd: input.cwd,
              scope: input.source.scope,
              type: input.type,
            }),
          ),
        ],
        { concurrency: 2 },
      );
      const fields = yield* Effect.forEach(
        required.filter((name) => name !== "标题"),
        (name) =>
          Effect.gen(function* () {
            const field = allFields.find(
              (entry) => entry.name === name && entry.canEdit && entry.scopes.includes(input.type),
            );
            if (!field)
              return yield* new RequirementIssueError({
                operation: "metadata",
                reason: "unavailable",
              });
            const isPersonField = field.type.includes("user");
            const choices = field.possibleValues?.length
              ? field.possibleValues
                  .filter((option) => !option.disabled)
                  .map((option) => ({ value: String(option.value), label: option.displayValue }))
              : /user|list|priority|classify|module|version|iteration|label|parent|org|cascader/u.test(
                    field.type,
                  )
                ? yield* cachedOptions(
                    input.cwd,
                    input.source.scope,
                    field.type,
                    field.variable,
                    input.type,
                    [
                      "--subtype-id",
                      input.subtype,
                      "--field-id",
                      String(field.id),
                      "--keyword",
                      isPersonField ? (input.query ?? "") : "",
                    ],
                  )
                : [];
            return {
              variable: field.variable,
              label: field.name,
              type: isPersonField
                ? ("person" as const)
                : field.type.includes("time")
                  ? ("date" as const)
                  : choices.length
                    ? ("select" as const)
                    : ("text" as const),
              required: true,
              multiple: field.multiple,
              options: choices,
            };
          }),
        { concurrency: 2 },
      );
      return { subtypes, fields };
    }),
    create: Effect.fn("MepIssueBoard.create")(function* (input) {
      if (!input.subtype)
        return yield* new RequirementIssueError({
          operation: "create",
          reason: "validation",
          fields: [{ variable: "subtypeId", message: "Select a work item subtype." }],
        });
      const args = [
        "workitem-create",
        "--type",
        input.type,
        "--project-id",
        input.source.scope,
        "--subtype",
        input.subtype,
        "--title",
        input.title,
        "--desc",
        input.body,
        "--yes",
      ];
      if (input.assignees[0]) args.push("--assigned", input.assignees[0]);
      for (const [variable, value] of Object.entries(input.fields)) {
        if (
          !/^(?:customField\d+|priority|assigned|cc|parentId|moduleId|severity|expectStart|expectClose)$/u.test(
            variable,
          )
        )
          return yield* new RequirementIssueError({ operation: "create", reason: "validation" });
        if (value) args.push("--set", `${variable}=${value}`);
      }
      const stdout = yield* run(input.cwd, args, true).pipe(
        Effect.ensuring(Cache.invalidateAll(searchCache)),
      );
      // ones2 has no JSON create result; verify its returned id through the structured detail command.
      const id = /^\s*工作项 ID[：:]\s+([1-9]\d*)\s*$/mu.exec(stdout)?.[1];
      if (!id)
        return yield* new RequirementIssueError({ operation: "create", reason: "outcome-unknown" });
      return yield* read({
        cwd: input.cwd,
        source: input.source,
        id,
        includeTransitions: false,
      }).pipe(
        Effect.mapError(
          (cause) =>
            new RequirementIssueError({ operation: "create", reason: "outcome-unknown", cause }),
        ),
      );
    }),
    setState: Effect.fn("MepIssueBoard.setState")(function* (
      input: Parameters<Board["setState"]>[0] & { byName?: boolean },
    ) {
      const current = yield* read(input);
      const matches = current.transitions.filter(
        (option) => (input.byName ? option.label : option.value) === input.state,
      );
      if (matches.length !== 1)
        return yield* new RequirementIssueError({ operation: "setState", reason: "invalid-state" });
      const next = matches[0]!.value;
      yield* run(
        input.cwd,
        [
          "workitem-update",
          "-i",
          input.id,
          "--space",
          input.source.scope,
          "--set",
          `state=${next}`,
          "--yes",
        ],
        true,
      ).pipe(Effect.ensuring(Cache.invalidateAll(searchCache)));
      const updated = yield* readRow(input);
      if (String(updated.state.value) !== next)
        return yield* new RequirementIssueError({
          operation: "setState",
          reason: "outcome-unknown",
        });
    }),
  } satisfies Board;
  return { ...board, getViewer };
});
