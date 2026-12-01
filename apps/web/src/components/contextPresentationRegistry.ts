import { COMPOSER_CONTEXT_KINDS, type KnownComposerContextKind } from "@t3tools/contracts";

import { NOTE_CONTEXT_KIND } from "../lib/noteContext";

/** The contract's kinds plus the web's own: a note travels as an unknown record's payload. */
export type ContextPresentationKind = KnownComposerContextKind | typeof NOTE_CONTEXT_KIND;

export interface ContextPresentationCapability {
  details: "none" | "tooltip" | "popover";
  expanded: "none" | "inline-block" | "modal";
  defaultDraftView: "compact" | "expanded";
}

export interface ContextPresentationDefinition {
  kind: ContextPresentationKind;
  capabilities: ContextPresentationCapability;
}

const DEFINITIONS = [
  {
    kind: "image",
    capabilities: { details: "tooltip", expanded: "modal", defaultDraftView: "compact" },
  },
  {
    kind: "file",
    capabilities: { details: "tooltip", expanded: "modal", defaultDraftView: "compact" },
  },
  {
    kind: "terminal",
    capabilities: { details: "popover", expanded: "none", defaultDraftView: "compact" },
  },
  {
    kind: "element",
    capabilities: { details: "popover", expanded: "none", defaultDraftView: "compact" },
  },
  {
    kind: "preview-annotation",
    capabilities: { details: "popover", expanded: "modal", defaultDraftView: "compact" },
  },
  {
    kind: "review-comment",
    capabilities: { details: "popover", expanded: "none", defaultDraftView: "compact" },
  },
  {
    kind: "mention",
    capabilities: { details: "none", expanded: "none", defaultDraftView: "compact" },
  },
  {
    kind: "skill",
    capabilities: { details: "tooltip", expanded: "none", defaultDraftView: "compact" },
  },
  {
    kind: "thread",
    capabilities: { details: "tooltip", expanded: "none", defaultDraftView: "compact" },
  },
  {
    kind: "slack",
    capabilities: { details: "tooltip", expanded: "none", defaultDraftView: "compact" },
  },
  {
    kind: "environment",
    capabilities: { details: "tooltip", expanded: "none", defaultDraftView: "compact" },
  },
  {
    kind: "response",
    capabilities: { details: "none", expanded: "inline-block", defaultDraftView: "compact" },
  },
  {
    kind: NOTE_CONTEXT_KIND,
    capabilities: { details: "tooltip", expanded: "none", defaultDraftView: "compact" },
  },
] as const satisfies ReadonlyArray<ContextPresentationDefinition>;

function buildDefinitionRegistry(
  definitions: ReadonlyArray<ContextPresentationDefinition>,
): ReadonlyMap<ContextPresentationKind, ContextPresentationDefinition> {
  const registry = new Map<ContextPresentationKind, ContextPresentationDefinition>();
  for (const definition of definitions) {
    if (registry.has(definition.kind)) {
      throw new Error(`Duplicate context presentation definition: ${definition.kind}`);
    }
    registry.set(definition.kind, definition);
  }
  const kinds: ReadonlyArray<ContextPresentationKind> = [
    ...COMPOSER_CONTEXT_KINDS,
    NOTE_CONTEXT_KIND,
  ];
  for (const kind of kinds) {
    if (!registry.has(kind)) {
      throw new Error(`Missing context presentation definition: ${kind}`);
    }
  }
  return registry;
}

const CONTEXT_PRESENTATION_DEFINITIONS = buildDefinitionRegistry(DEFINITIONS);

function contextPresentationDefinition(
  kind: ContextPresentationKind,
): ContextPresentationDefinition {
  return CONTEXT_PRESENTATION_DEFINITIONS.get(kind)!;
}

export interface ContextPresentationHandler<TRecord, TRenderContext, TResult> {
  kind: ContextPresentationKind;
  canRender?: (record: TRecord, context: TRenderContext) => boolean;
  render: (
    record: TRecord,
    context: TRenderContext,
    definition: ContextPresentationDefinition,
  ) => TResult;
}

export interface ContextPresentationRegistry<TRecord, TRenderContext, TResult> {
  definition(kind: ContextPresentationKind): ContextPresentationDefinition;
  render(kind: string, record: TRecord | undefined, context: TRenderContext): TResult;
}

export function createContextPresentationRegistry<TRecord, TRenderContext, TResult>(options: {
  handlers: ReadonlyArray<ContextPresentationHandler<TRecord, TRenderContext, TResult>>;
  requiredKinds?: ReadonlyArray<ContextPresentationKind>;
  fallback: (kind: string, record: TRecord | undefined, context: TRenderContext) => TResult;
}): ContextPresentationRegistry<TRecord, TRenderContext, TResult> {
  const handlers = new Map<
    ContextPresentationKind,
    ContextPresentationHandler<TRecord, TRenderContext, TResult>
  >();
  for (const handler of options.handlers) {
    if (handlers.has(handler.kind)) {
      throw new Error(`Duplicate context presentation handler: ${handler.kind}`);
    }
    handlers.set(handler.kind, handler);
  }
  for (const kind of options.requiredKinds ?? []) {
    if (!handlers.has(kind)) {
      throw new Error(`Missing context presentation handler: ${kind}`);
    }
  }

  return {
    definition: contextPresentationDefinition,
    render(kind, record, context) {
      const handler = handlers.get(kind as ContextPresentationKind);
      if (!handler || record === undefined || handler.canRender?.(record, context) === false) {
        return options.fallback(kind, record, context);
      }
      return handler.render(record, context, contextPresentationDefinition(handler.kind));
    },
  };
}
