import {
  OrchestratorMcpDelegateTaskInput,
  OrchestratorMcpSaveScheduledTaskInput,
} from "@t3tools/contracts/orchestratorMcp";
import { expect, it } from "@effect/vitest";
import * as Schema from "effect/Schema";
import * as SchemaAST from "effect/SchemaAST";
import { Tool } from "effect/ai";

import { ThemeToolkit } from "./toolkits/theme/tools.ts";
import { ProjectToolkit } from "./toolkits/project/tools.ts";
import {
  advertisedJsonSchema,
  argumentLocation,
  inputCheckSchema,
  unknownArgumentDetails,
} from "./advertisedJsonSchema.ts";
import { MCP_TOOLKITS } from "./toolkits.testkit.ts";

const unknownArguments = (schema: unknown, value: unknown) =>
  unknownArgumentDetails(schema, value).map((entry) => entry.path);

/** Each description written on a decoded schema, one of its checks or a key, at any depth. */
const writtenDescriptions = (root: SchemaAST.AST): ReadonlySet<string> => {
  const found = new Set<string>();
  const seen = new Set<SchemaAST.AST>();
  const visit = (ast: SchemaAST.AST): void => {
    if (seen.has(ast)) return;
    seen.add(ast);
    // A form sent only as JSON text, such as a linked peer's Auto preview, is never advertised.
    const encoded = ast.encoding?.at(-1)?.to;
    if (encoded !== undefined && SchemaAST.isString(encoded) && !SchemaAST.isString(ast)) return;
    for (const annotations of [
      ast.annotations,
      ast.context?.annotations,
      ...(ast.checks ?? []).map((check) => check.annotations),
    ]) {
      if (typeof annotations?.description === "string") found.add(annotations.description);
    }
    if (SchemaAST.isObjects(ast)) {
      for (const property of ast.propertySignatures) visit(property.type);
      for (const index of ast.indexSignatures) visit(index.type);
    } else if (SchemaAST.isArrays(ast)) {
      for (const element of [...ast.elements, ...ast.rest]) visit(element);
    } else if (SchemaAST.isUnion(ast)) {
      for (const member of ast.types) visit(member);
    } else if (SchemaAST.isSuspend(ast)) {
      visit(ast.thunk());
    }
  };
  visit(root);
  return found;
};

const advertisedDescriptions = (node: unknown, found = new Set<string>()): ReadonlySet<string> => {
  if (Array.isArray(node)) for (const item of node) advertisedDescriptions(item, found);
  else if (typeof node === "object" && node !== null) {
    for (const [key, value] of Object.entries(node)) {
      if (key === "description" && typeof value === "string") found.add(value);
      else advertisedDescriptions(value, found);
    }
  }
  return found;
};

// JSON Schema describes the encoded side, so a description `.annotate` puts on the decoded side of
// a transformation, such as a trimmed string, never reaches the agent; `annotateEncoded` does.
it("advertises every description written on a served tool's input", () => {
  const lost = MCP_TOOLKITS.flatMap((toolkit): ReadonlyArray<Tool.Any> =>
    Object.values(toolkit.tools),
  ).flatMap((tool) => {
    const advertised = [...advertisedDescriptions(advertisedJsonSchema(tool))];
    return [...writtenDescriptions(tool.parametersSchema.ast)]
      .filter((description) => !advertised.some((text) => text.includes(description)))
      .map((description) => `${tool.name}: ${description}`);
  });
  expect(lost).toEqual([]);
});

it("drops JSON noise, merges tagged unions, and keeps null and per-tag requirements", () => {
  const Every = Schema.Struct({ ms: Schema.Int });
  const tool = Tool.make("example", {
    parameters: Schema.Struct({
      threadId: Schema.optional(Schema.NullOr(Schema.String)),
      beforeRunId: Schema.NullOr(Schema.String),
      limit: Schema.optional(Schema.Int),
      every: Schema.Union([Every, Schema.fromJsonString(Every)]),
      target: Schema.optional(
        Schema.NullOr(
          Schema.Union([
            Schema.Struct({
              kind: Schema.Literal("url"),
              url: Schema.String.annotate({ description: "Page URL." }),
            }),
            Schema.Struct({ kind: Schema.Literal("number"), number: Schema.Int }).annotate({
              description: "By number.",
            }),
            Schema.Struct({ kind: Schema.Literal("none"), number: Schema.optional(Schema.Int) }),
          ]),
        ),
      ),
    }),
  });

  expect(advertisedJsonSchema(tool)).toEqual({
    type: "object",
    properties: {
      threadId: { type: "string" },
      beforeRunId: { type: ["string", "null"] },
      limit: { type: "integer" },
      every: { type: "object", properties: { ms: { type: "integer" } }, required: ["ms"] },
      target: {
        type: "object",
        properties: {
          kind: {
            type: "string",
            enum: ["url", "number", "none"],
            description: "'number': By number.",
          },
          url: { type: "string", description: "Page URL. Required when kind is 'url'." },
          number: { type: "integer", description: "Required when kind is 'number'." },
        },
        required: ["kind"],
      },
    },
    required: ["beforeRunId", "every"],
  });
});

it("advertises the model selection the scheduled-task decoder requires", () => {
  const tool = Tool.make("schedule_task", { parameters: OrchestratorMcpSaveScheduledTaskInput });
  const advertised = advertisedJsonSchema(tool) as {
    properties: { modelSelection: Record<string, unknown> };
  };

  expect(advertised.properties.modelSelection.properties).not.toHaveProperty("quotaBinding");
  expect(advertised.properties.modelSelection).toMatchObject({
    type: "object",
    required: ["instanceId", "model"],
    properties: {
      instanceId: { type: "string" },
      model: { type: "string", minLength: 1 },
      options: { type: "array" },
      quotaAwareAuto: { type: "boolean" },
    },
  });
});

it("advertises the public workflow and Auto options while keeping linked-peer proof private", () => {
  const delegate = Tool.make("delegate_task", { parameters: OrchestratorMcpDelegateTaskInput });
  const workflow = {
    participant: "research",
    rounds: [
      {
        id: "first",
        minimumDistinctDrivers: 2,
        participants: [
          { id: "research", targets: [{ anyCompatible: true }] },
          {
            id: "review",
            targets: [
              { differentDriverFrom: ["research"], options: [{ id: "effort", value: "high" }] },
            ],
          },
        ],
      },
    ],
  };
  const schema = advertisedJsonSchema(delegate);
  expect(
    unknownArguments(schema, { reviewTarget: { path: "/work/candidate", head: "a".repeat(40) } }),
  ).toEqual([]);
  expect(unknownArguments(schema, { workflowParticipation: workflow })).toEqual([]);
  expect(
    unknownArguments(schema, {
      workflowParticipation: { ...workflow, rounds: [{ ...workflow.rounds[0], secret: true }] },
    }),
  ).toEqual(["workflowParticipation.rounds[0].secret"]);
  expect(JSON.stringify(schema).match(/"differentDriverFrom"/g)).toHaveLength(1);
  const launch = advertisedJsonSchema(ProjectToolkit.tools.t3_thread_launch);
  expect(unknownArguments(launch, { auto: { quotaAware: true, options: [] } })).toEqual([]);
  expect(unknownArguments(launch, { auto: { quotaAware: "confirm", binding: {} } })).toEqual([
    "auto.binding",
  ]);
  expect(JSON.stringify(launch)).not.toContain('"quotaBinding"');
});

it("finds the arguments a schema does not take, but none under a shape that keeps other keys", () => {
  const tool = Tool.make("example", {
    parameters: Schema.Struct({
      name: Schema.optionalKey(Schema.String),
      workspace: Schema.optionalKey(Schema.NullOr(Schema.Struct({ type: Schema.String }))),
      scripts: Schema.optionalKey(Schema.Array(Schema.Struct({ id: Schema.String }))),
      target: Schema.optionalKey(
        Schema.Union([
          Schema.Struct({ kind: Schema.Literal("url"), url: Schema.String }),
          Schema.Struct({ kind: Schema.Literal("none") }),
        ]),
      ),
      accounts: Schema.optionalKey(
        Schema.Record(Schema.String, Schema.Struct({ enabled: Schema.Boolean })),
      ),
      config: Schema.optionalKey(Schema.Record(Schema.String, Schema.Unknown)),
      options: Schema.optionalKey(Schema.Unknown),
      overrides: Schema.optionalKey(
        Schema.StructWithRest(Schema.Struct({ a: Schema.String }), [
          Schema.Record(Schema.String, Schema.Unknown),
        ]),
      ),
    }),
  });
  const args = {
    name: "x",
    added: 1,
    workspace: { type: "root", startFromOrigin: false },
    scripts: [{ id: "a" }, { id: "b", async: true }],
    target: { kind: "url", url: "https://example.com", extra: 1 },
    accounts: { claude: { enabled: true, other: 1 } },
    config: { other: 1 },
    options: { other: 1 },
    overrides: { a: "x", other: 1 },
    unset: undefined,
  };
  const unknown = ["added", "workspace.startFromOrigin", "scripts[1].async", "target.extra"];

  // As this version advertises it, and as versions before the compact schemas did.
  expect(unknownArguments(advertisedJsonSchema(tool), args)).toEqual(unknown);
  expect(unknownArguments(Tool.getJsonSchema(tool), args)).toEqual(unknown);
  expect(unknownArguments(Tool.getJsonSchema(Tool.make("none")), { added: 1 })).toEqual(["added"]);
});

it("advertises only string enum values, which Gemini requires", () => {
  const enumValues: Array<unknown> = [];
  const collect = (node: unknown): void => {
    if (Array.isArray(node)) return node.forEach(collect);
    if (typeof node !== "object" || node === null) return;
    for (const [key, value] of Object.entries(node)) {
      if (key === "enum" && Array.isArray(value)) enumValues.push(...value);
      else collect(value);
    }
  };
  collect(advertisedJsonSchema(ThemeToolkit.tools.t3_theme_set));

  expect(enumValues.filter((value) => typeof value !== "string")).toEqual([]);
});

it("finds unknown keys inside an argument sent as JSON text, keeping merged tagged-union keys", () => {
  const delegate = inputCheckSchema(
    Tool.make("delegate_task", { parameters: OrchestratorMcpDelegateTaskInput }),
  );
  const schedule = inputCheckSchema(
    Tool.make("schedule_task", { parameters: OrchestratorMcpSaveScheduledTaskInput }),
  );
  const launch = inputCheckSchema(ProjectToolkit.tools.t3_thread_launch);

  expect(
    unknownArguments(delegate, { target: JSON.stringify({ model: "gpt-5", modl: "gpt-5" }) }),
  ).toEqual(["target.modl"]);
  // A key of another tag decodes as before: dropped, not refused.
  expect(
    unknownArguments(schedule, {
      schedule: JSON.stringify({ type: "interval", everyMs: 60_000, timeOfDay: "09:00" }),
    }),
  ).toEqual([]);
  expect(
    unknownArguments(schedule, { schedule: JSON.stringify({ type: "interval", every: 60_000 }) }),
  ).toEqual(["schedule.every"]);
  expect(
    unknownArguments(launch, {
      auto: JSON.stringify({
        quotaAware: "preview",
        seat: { participant: { id: "a", model: "x" } },
      }),
    }),
  ).toEqual(["auto.seat.participant.model"]);
  // Text that is not JSON is decoding's to refuse.
  expect(unknownArguments(delegate, { target: "{not json" })).toEqual([]);
  // Arrays no shape takes are not walked, however deep.
  const deep = "[".repeat(20_000) + "]".repeat(20_000);
  expect(unknownArguments(delegate, { target: deep })).toEqual([]);
  expect(unknownArguments(delegate, { target: JSON.parse(deep) })).toEqual([]);
  // A peer sees only the advertised schema, which has no JSON-string forms to read.
  expect(
    unknownArguments(advertisedJsonSchema(ProjectToolkit.tools.t3_thread_launch), {
      auto: JSON.stringify({ quotaAware: "preview", extra: true }),
    }),
  ).toEqual([]);
});

/**
 * Each struct position in `schema`, JSON-string forms included, with the arguments that send a
 * key no struct takes there. Records and other shapes that keep any key get no probe, but a struct
 * in a record's values or a tuple gets one the check cannot see, since it walks neither.
 */
const structProbes = (
  schema: unknown,
  place: (value: unknown) => unknown = (value) => value,
  at = "",
): Array<{ readonly path: string; readonly args: unknown }> => {
  if (typeof schema !== "object" || schema === null || Array.isArray(schema)) return [];
  const node = schema as Record<string, unknown>;
  const branches = [node.anyOf, node.oneOf, node.allOf].flatMap((list) =>
    Array.isArray(list) ? list : [],
  );
  const own: Array<{ readonly path: string; readonly args: unknown }> = [];
  if (typeof node.$ref === "string") own.push({ path: at, args: place({ [PROBE]: true }) });
  if (node.contentMediaType === "application/json") {
    own.push(...structProbes(node.contentSchema, (value) => place(JSON.stringify(value)), at));
  }
  if (typeof node.properties === "object" && node.properties !== null) {
    if (typeof node.additionalProperties !== "object") {
      own.push({ path: at === "" ? PROBE : `${at}.${PROBE}`, args: place({ [PROBE]: true }) });
    }
    for (const [name, property] of Object.entries(node.properties)) {
      own.push(
        ...structProbes(
          property,
          (value) => place({ [name]: value }),
          at === "" ? name : `${at}.${name}`,
        ),
      );
    }
  }
  if (node.items !== undefined) {
    own.push(...structProbes(node.items, (value) => place([value]), `${at}[0]`));
  }
  const unwalked = [
    ...(Array.isArray(node.prefixItems) ? node.prefixItems : []),
    ...(typeof node.additionalProperties === "object" ? [node.additionalProperties] : []),
    ...(typeof node.patternProperties === "object" && node.patternProperties !== null
      ? Object.values(node.patternProperties)
      : []),
  ];
  for (const value of unwalked) own.push(...structProbes(value, () => undefined, `${at}.*`));
  return [...own, ...branches.flatMap((branch) => structProbes(branch, place, at))];
};
const PROBE = "notAnArgument";

/** The struct positions in `tool`'s input where the check would let an unknown key through. */
const uncheckedStructs = (tool: Tool.Any) => {
  const schema = inputCheckSchema(tool);
  return structProbes(schema).flatMap(({ path, args }) =>
    unknownArguments(schema, args).includes(path) ? [] : [`${tool.name}: ${path}`],
  );
};

// A `$ref`, `allOf` or another keyword the check cannot read would silently stop it from
// refusing unknown keys under that struct, as `Schema.fromJsonString` forms did.
it("refuses an unknown key at every struct of every served tool's input", () => {
  const unchecked = MCP_TOOLKITS.flatMap((toolkit): ReadonlyArray<Tool.Any> =>
    Object.values(toolkit.tools),
  ).flatMap(uncheckedStructs);

  expect(unchecked).toEqual([]);
});

it("reports a struct the check cannot reach, such as one in a record's values", () => {
  const byName = Tool.make("by_name", {
    parameters: Schema.Struct({
      byName: Schema.Record(Schema.String, Schema.Struct({ id: Schema.String })),
    }),
  });

  expect(uncheckedStructs(byName)).toEqual(["by_name: byName.*.notAnArgument"]);
});

it("finds the object that takes a misplaced key nearest to where it was sent", () => {
  const delegate = advertisedJsonSchema(
    Tool.make("delegate_task", { parameters: OrchestratorMcpDelegateTaskInput }),
  );
  const launch = advertisedJsonSchema(ProjectToolkit.tools.t3_thread_launch);

  expect(
    argumentLocation(delegate, "model", ["workflowParticipation", "rounds", 1, "participants", 2]),
  ).toEqual(["workflowParticipation", "rounds", 1, "participants", 2, "targets", 0]);
  expect(argumentLocation(delegate, "model", [])).toEqual(["target"]);
  expect(argumentLocation(delegate, "task", ["target"])).toEqual([]);
  // Only an unrelated object takes it, so it says nothing.
  expect(argumentLocation(delegate, "participants", ["target"])).toBeUndefined();
  expect(argumentLocation(delegate, "nowhere", [])).toBeUndefined();
  // Only a linked peer's JSON-only Auto preview takes these, which the agent never sees.
  expect(argumentLocation(launch, "seat", ["auto"])).toBeUndefined();
  expect(argumentLocation(launch, "binding", [])).toBeUndefined();
});
