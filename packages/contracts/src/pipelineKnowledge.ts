import * as Schema from "effect/Schema";

export const PIPELINE_REFERENCE_KINDS = [
  "crystal",
  "file",
  "thread",
  "message",
  "snippet",
  "bundle",
  "bws",
  "review",
  "feishu",
  "scratch",
] as const;
const ReferenceKind = Schema.Literals(PIPELINE_REFERENCE_KINDS);
export type PipelineReferenceKind = typeof ReferenceKind.Type;
const Text = Schema.String.check(Schema.isMaxLength(50_000));
const Short = Schema.String.check(Schema.isMaxLength(200));
const Id = Short.check(Schema.isMinLength(1));
export const ReferenceUri = Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(4096));
const Timestamp = Schema.String;
const PathId = Schema.Struct({ id: Id });
const OptionalThread = Schema.optionalKey(Id);
const Flags = Schema.Literals(["true", "false"]);

export const PipelineReferenceSearch = Schema.Struct({
  q: Schema.optionalKey(Short),
  threadId: OptionalThread,
  projectId: Schema.optionalKey(Id),
});
export const PipelineReferenceLookup = Schema.Struct({
  uri: ReferenceUri,
  threadId: OptionalThread,
  full: Schema.optionalKey(Flags),
});
export const PipelineGraphQuery = Schema.Struct({
  uri: ReferenceUri,
  threadId: OptionalThread,
  depth: Schema.optionalKey(Schema.Literals(["1", "2"])),
});

export const PipelineReferenceCandidate = Schema.Struct({
  uri: ReferenceUri,
  kind: ReferenceKind,
  title: Schema.String,
  subtitle: Schema.optionalKey(Schema.String),
  score: Schema.Number,
  updatedAt: Timestamp,
  backlinkCount: Schema.Number,
});
export type PipelineReferenceCandidate = typeof PipelineReferenceCandidate.Type;

export const PipelineResolvedReference = Schema.Struct({
  uri: ReferenceUri,
  kind: ReferenceKind,
  title: Schema.String,
  exists: Schema.Boolean,
  summary: Schema.String,
  body: Schema.optionalKey(Schema.String),
  threadId: OptionalThread,
  messageId: Schema.optionalKey(Id),
});
export type PipelineResolvedReference = typeof PipelineResolvedReference.Type;

export const PipelineReferenceLink = Schema.Struct({
  fromUri: ReferenceUri,
  toUri: ReferenceUri,
  toKind: ReferenceKind,
  source: Schema.Literals(["message", "body", "manual"]),
  threadId: Schema.NullOr(Id),
  messageId: Schema.NullOr(Id),
  role: Schema.NullOr(Schema.Literals(["user", "assistant"])),
  label: Schema.NullOr(Schema.String),
  createdAt: Timestamp,
});
export type PipelineReferenceLink = typeof PipelineReferenceLink.Type;

export const PipelineBacklink = Schema.Struct({
  ...PipelineReferenceLink.fields,
  threadTitle: Schema.NullOr(Schema.String),
  excerpt: Schema.NullOr(
    Schema.Struct({ before: Schema.String, match: Schema.String, after: Schema.String }),
  ),
});
export const PipelineGraph = Schema.Struct({
  nodes: Schema.Array(PipelineResolvedReference),
  edges: Schema.Array(PipelineReferenceLink),
  backlinks: Schema.Array(PipelineBacklink),
  outlinks: Schema.Array(PipelineReferenceLink),
});
export const PipelineManualLink = Schema.Struct({
  fromUri: ReferenceUri,
  toUri: ReferenceUri,
  label: Schema.optionalKey(Short),
});

export const CRYSTAL_TYPES = ["entity", "concept", "claim", "process", "rule", "project"] as const;
export const CrystalType = Schema.Literals(CRYSTAL_TYPES);
export type CrystalType = typeof CrystalType.Type;
const Slot = Schema.Literals([1, 2, 3]);
const ChecklistField = Schema.Struct({
  value: Text,
  sources: Schema.Array(ReferenceUri).check(Schema.isMaxLength(50)),
  conflict: Schema.optionalKey(Schema.Boolean),
});
export const CrystalChecklist = Schema.Record(Schema.String, ChecklistField);
export type CrystalChecklist = typeof CrystalChecklist.Type;
export const CrystalValidation = Schema.Struct({
  ready: Schema.Boolean,
  missing: Schema.Array(Schema.String),
  conflicted: Schema.Array(Schema.String),
});
export const Crystal = Schema.Struct({
  id: Id,
  name: Short,
  origin: Schema.Literals(["nucleus", "seed"]),
  stage: Schema.Literals(["candidate", "formal"]),
  type: Schema.NullOr(CrystalType),
  slot: Schema.NullOr(Slot),
  dormant: Schema.Boolean,
  notified: Schema.Boolean,
  checklist: CrystalChecklist,
  createdAt: Timestamp,
  updatedAt: Timestamp,
  formalAt: Schema.NullOr(Timestamp),
});
export type Crystal = typeof Crystal.Type;
export const CrystalMaterialRef = Schema.Union([
  Schema.Struct({ kind: Schema.Literal("turn"), threadId: Id, anchorId: Id }),
  Schema.Struct({ kind: Schema.Literal("bundle"), bundleId: Id }),
  Schema.Struct({ kind: Schema.Literal("note"), text: Text }),
]);
export type CrystalMaterialRef = typeof CrystalMaterialRef.Type;
export const CrystalDetail = Schema.Struct({
  crystal: Crystal,
  materials: Schema.Array(
    Schema.Struct({
      id: Schema.Number,
      ref: CrystalMaterialRef,
      source: Schema.Literals(["auto", "auto-semantic", "user"]),
      preview: Schema.optionalKey(Schema.String),
    }),
  ),
  validation: CrystalValidation,
  related: Schema.Array(
    Schema.Struct({
      id: Id,
      name: Short,
      stage: Crystal.fields.stage,
      shared: Schema.Number,
    }),
  ),
});
export const CrystalOverview = Schema.Struct({
  contourCount: Schema.Number,
  slots: Schema.Array(Crystal),
  backpack: Schema.Array(Crystal),
  formal: Schema.Array(Crystal),
});
export const CrystalConfirm = Schema.Struct({
  name: Schema.optionalKey(Short),
  checklist: Schema.optionalKey(CrystalChecklist),
});
const Gate = Schema.Struct({ count: Schema.Number, turns: Schema.Number, spread: Schema.Number });
export const CrystalConfig = Schema.Struct({
  passiveEnabled: Schema.Boolean,
  semanticScanEnabled: Schema.Boolean,
  contour: Gate,
  nucleus: Gate,
  dormantDays: Schema.Number,
});
export type CrystalConfig = typeof CrystalConfig.Type;
const AnchorList = Schema.Array(Id).check(Schema.isMinLength(1), Schema.isMaxLength(100));
export const CrystalAction = Schema.Union([
  Schema.Struct({
    action: Schema.Literal("createSeed"),
    name: Short,
    threadId: OptionalThread,
    bundleIds: Schema.optionalKey(AnchorList),
    anchorIds: Schema.optionalKey(AnchorList),
  }),
  Schema.Struct({
    action: Schema.Literal("createBundle"),
    threadId: Id,
    anchorIds: AnchorList,
    name: Schema.optionalKey(Short),
  }),
  Schema.Struct({ action: Schema.Literal("setSlot"), id: Id, slot: Schema.NullOr(Slot) }),
  Schema.Struct({ action: Schema.Literal("setDormant"), id: Id, dormant: Schema.Boolean }),
  Schema.Struct({ action: Schema.Literal("setType"), id: Id, type: CrystalType }),
  Schema.Struct({ action: Schema.Literal("saveChecklist"), id: Id, checklist: CrystalChecklist }),
  Schema.Struct({ action: Schema.Literal("prefill"), id: Id }),
  Schema.Struct({
    action: Schema.Literal("cancel"),
    id: Id,
    keepObserving: Schema.optionalKey(Schema.Boolean),
  }),
  Schema.Struct({ action: Schema.Literal("attachLatestTurn"), id: Id, threadId: Id }),
  Schema.Struct({ action: Schema.Literal("attachMaterial"), id: Id, ref: CrystalMaterialRef }),
  Schema.Struct({ action: Schema.Literal("removeMaterial"), id: Id, materialId: Schema.Number }),
  Schema.Struct({ action: Schema.Literal("delete"), id: Id }),
]);

const OptionalSourceUri = Schema.optionalKey(ReferenceUri);
export const ScratchItem = Schema.Struct({
  id: Id,
  uri: ReferenceUri,
  threadId: Schema.NullOr(Id),
  label: Short,
  content: Text,
  sourceKind: Schema.Literals(["text", "reference"]),
  sourceUri: Schema.NullOr(ReferenceUri),
  promotedUri: Schema.NullOr(ReferenceUri),
  createdAt: Timestamp,
  expiresAt: Timestamp,
  status: Schema.Literals(["active", "expiring_soon", "expired"]),
  isCited: Schema.Boolean,
});
export type ScratchItem = typeof ScratchItem.Type;
export const ScratchCapture = Schema.Struct({
  threadId: OptionalThread,
  label: Schema.optionalKey(Short),
  content: Text,
  sourceUri: OptionalSourceUri,
});
export const ScratchPromote = Schema.Struct({
  target: Schema.Literals(["snippet", "seed"]),
  threadId: OptionalThread,
});
export const PipelineSnippet = Schema.Struct({
  id: Id,
  uri: ReferenceUri,
  threadId: Schema.NullOr(Id),
  messageId: Schema.NullOr(Id),
  title: Short,
  text: Text,
  createdAt: Timestamp,
  updatedAt: Timestamp,
});
export const SnippetAction = Schema.Union([
  Schema.Struct({
    action: Schema.Literal("save"),
    id: Schema.optionalKey(Id),
    threadId: Schema.optionalKey(Schema.NullOr(Id)),
    messageId: Schema.optionalKey(Id),
    title: Schema.optionalKey(Short),
    text: Text,
  }),
  Schema.Struct({ action: Schema.Literal("delete"), id: Id }),
]);

export class PipelineKnowledgeInvalid extends Schema.TaggedError<PipelineKnowledgeInvalid>()(
  "PipelineKnowledgeInvalid",
  { code: Schema.Literals(["invalid_input", "invalid_uri"]) },
  { httpApiStatus: 400 },
) {}
export class PipelineKnowledgeMissing extends Schema.TaggedError<PipelineKnowledgeMissing>()(
  "PipelineKnowledgeMissing",
  { code: Schema.Literal("not_found") },
  { httpApiStatus: 404 },
) {}
export class PipelineKnowledgeConflict extends Schema.TaggedError<PipelineKnowledgeConflict>()(
  "PipelineKnowledgeConflict",
  {
    code: Schema.Literals([
      "slots_full",
      "not_ready",
      "no_materials",
      "model_unavailable",
      "invalid_model_answer",
      "expired",
    ]),
    validation: Schema.optionalKey(CrystalValidation),
  },
  { httpApiStatus: 409 },
) {}

export const PipelineObjectPath = PathId;
