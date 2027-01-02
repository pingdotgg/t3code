import type { SDKJsonValue } from "@cursor/sdk";

import { disabledCursorSkillsMarker, hideDisabledCursorSkills } from "./disabledSkills.ts";
import {
  type CursorProjectRulesLoader,
  loadCursorProjectRules,
  onlyCursorUserRules,
} from "./projectRules.ts";

/** Changes to the context Cursor's SDK sends with one run. Plain data, so it crosses to the worker. */
export interface CursorRequestContextEdits {
  /** T3's instructions, kept as a rule so they outlive compaction. */
  readonly instructions?: string;
  /** Names of the skills the user switched off. */
  readonly disabledSkills?: ReadonlyArray<string>;
  /**
   * Adds the workspace's rule files when the agent was opened without `"project"` settings.
   * `"user"` adds only those of the user's home folder.
   */
  readonly projectRules?: true | "user";
}

interface CursorRule {
  readonly fullPath: string;
  readonly content: string;
}

/** The `RequestContext` protobuf message Cursor builds a conversation's opening context from. */
interface CursorRequestContext {
  rules: Array<CursorRule>;
  agentSkills: Array<CursorRule>;
  readonly getType: () => {
    readonly fromJson: (json: SDKJsonValue) => CursorRequestContext;
  };
}

/** Edits, in place, a private copy of each request context one agent's run builds. */
type CursorRequestContextHook = (context: CursorRequestContext) => Promise<void>;

interface RequestContextResult {
  readonly result:
    | {
        readonly case: "success";
        readonly value: { readonly requestContext?: CursorRequestContext };
      }
    | { readonly case: "error" | "rejected" | undefined };
  readonly clone: () => RequestContextResult;
}

interface RequestContextExecutor {
  readonly execute: (...args: Array<unknown>) => Promise<RequestContextResult>;
}

interface Resource {
  readonly name: string;
}

interface Resources {
  readonly entries: () => Iterable<readonly [Resource, RequestContextExecutor]>;
  readonly register: (resource: Resource, executor: RequestContextExecutor) => void;
}

// The @cursor/sdk patch creates this map when the SDK loads. As each run starts, and for each
// subagent it runs locally, the patch calls the entry for the agent's id with that run's executors.
const REQUEST_CONTEXT_HOOKS = Symbol.for("@cursor/sdk.requestContext");

type RunHook = (resources: Resources, loadProjectRules?: CursorProjectRulesLoader) => void;

function requestContextHooks() {
  const hooks: unknown = Reflect.get(globalThis, REQUEST_CONTEXT_HOOKS);
  return hooks instanceof Map ? (hooks as Map<string, RunHook>) : undefined;
}

function hookRequestContext(resources: Resources, hook: CursorRequestContextHook) {
  for (const [resource, executor] of resources.entries()) {
    if (resource.name !== "request-context-executor") continue;
    resources.register(resource, {
      execute: async (...args) => {
        const result = await executor.execute(...args);
        if (result.result.case !== "success") return result;
        const edited = result.clone();
        if (edited.result.case === "success" && edited.result.value.requestContext !== undefined) {
          await hook(edited.result.value.requestContext);
        }
        return edited;
      },
    });
    return;
  }
}

/** Adds a rule given in protobuf JSON form. The SDK does not export the `CursorRule` class. */
function addCursorRule(context: CursorRequestContext, rule: SDKJsonValue) {
  context.rules.push(...context.getType().fromJson({ rules: [rule] }).rules);
}

function editsHook(
  { instructions, disabledSkills, projectRules }: CursorRequestContextEdits,
  loadProjectRules: CursorProjectRulesLoader | undefined,
): CursorRequestContextHook {
  // Starts now, while the SDK prepares the run.
  const addProjectRules = loadCursorProjectRules(
    projectRules === "user" && loadProjectRules !== undefined
      ? onlyCursorUserRules(loadProjectRules)
      : projectRules === true
        ? loadProjectRules
        : undefined,
  );
  return async (context) => {
    (await addProjectRules)(context);
    if (instructions !== undefined) {
      // Cursor rereads ordinary rules only after a compaction. It rereads saved user rules on
      // every turn, so changed instructions and older conversations pick them up at once.
      addCursorRule(context, {
        fullPath: "t3-code-instructions",
        content: instructions,
        type: { global: {} },
        source: "CURSOR_RULE_SOURCE_USER",
        isSavedUserRule: true,
      });
    }
    if (disabledSkills !== undefined && disabledSkills.length > 0) {
      await hideDisabledCursorSkills(context, disabledSkills);
      addCursorRule(context, disabledCursorSkillsMarker(disabledSkills));
    }
  };
}

/**
 * Binds request context edits to one agent's runs. Undefined when the loaded SDK lacks the hook.
 * Call `bind` before each run starts; a started run keeps the edits it started with.
 */
export function bindCursorRequestContext(agentId: string) {
  const hooks = requestContextHooks();
  if (hooks === undefined) return undefined;
  let bound: RunHook | undefined;
  const release = () => {
    if (bound !== undefined && hooks.get(agentId) === bound) hooks.delete(agentId);
    bound = undefined;
  };
  return {
    bind: (edits: CursorRequestContextEdits | undefined) => {
      hooks.delete(agentId);
      bound = undefined;
      if (edits === undefined) return;
      bound = (resources, loadProjectRules) =>
        hookRequestContext(resources, editsHook(edits, loadProjectRules));
      hooks.set(agentId, bound);
    },
    release,
  };
}
