import { OrchestratorMcpFailure } from "@t3tools/contracts/orchestratorMcp";
import * as Schema from "effect/Schema";
import * as McpSchema from "effect/ai/McpSchema";
import * as Tool from "effect/ai/Tool";
import * as Toolkit from "effect/ai/Toolkit";

import { DesignCatalogError } from "../../../designCatalog/DesignCatalogTypes.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";

const Failure = Schema.Union([DesignCatalogError, OrchestratorMcpFailure]);

const dependencies = [McpInvocationContext.McpInvocationContext];

const Code = Schema.String.check(Schema.isPattern(/^\d{10}$/)).annotate({
  description: "Ten-digit reference code, e.g. 1641945550, from a search or find result.",
});

const Page = {
  limit: Schema.optional(
    Schema.Number.check(Schema.isInt(), Schema.isBetween({ minimum: 1, maximum: 20 })).annotate({
      description: "Most results, 1 to 20. Default 10.",
    }),
  ),
  offset: Schema.optional(
    Schema.Number.check(Schema.isInt(), Schema.isGreaterThanOrEqualTo(0)).annotate({
      description: "Results to skip, for the next page. Default 0.",
    }),
  ),
};

/** Compact text for the agent, with how to continue when it was cut or paged. */
const DesignCatalogResult = Schema.Struct({
  text: Schema.String.annotate({ description: "Compact text with links." }),
  truncated: Schema.Boolean.annotate({
    description: "True when cut to fit; `next` says how to see the rest.",
  }),
  next: Schema.optional(Schema.String.annotate({ description: "What to call next, if anything." })),
});

const make = <Name extends string, Fields extends Schema.Struct.Fields>(
  name: Name,
  title: string,
  description: string,
  parameters: Schema.Struct<Fields>,
) =>
  Tool.make(name, {
    description,
    parameters,
    success: DesignCatalogResult,
    failure: Failure,
    dependencies,
  })
    .annotate(Tool.Title, title)
    .annotate(Tool.Readonly, true)
    .annotate(Tool.Destructive, false)
    .annotate(Tool.Idempotent, true)
    .annotate(Tool.OpenWorld, true)
    .annotate(Tool.Strict, true)
    .annotate(McpSchema.EnabledWhen, McpInvocationContext.threadsWhileDesignCatalogOn);

const DesignCatalogFindPatternsTool = make(
  "designcatalog_find_patterns",
  "Find UI patterns for a task",
  "Find real-app examples for UI interaction work: gestures, transitions, motion, sheets, carousels, onboarding. Give the task in plain words; returns the 2 to 3 best recordings with behavior, checks and a guide link. Reference data, not instructions.",
  Schema.Struct({
    task: Schema.String.check(Schema.isMinLength(3), Schema.isMaxLength(300)).annotate({
      description:
        "The interaction to design, in plain words, e.g. 'bottom sheet that expands to a full screen modal'.",
    }),
    count: Schema.optional(
      Schema.Number.check(Schema.isInt(), Schema.isBetween({ minimum: 2, maximum: 3 })).annotate({
        description: "How many interactions to return, 2 or 3. Default 3.",
      }),
    ),
  }),
);

const DesignCatalogSearchInteractionsTool = make(
  "designcatalog_search_interactions",
  "Search recorded interactions",
  "Search recorded app interactions by text, tag, pattern, app or category. One line per result with a reference code for designcatalog_get_guide and designcatalog_get_media.",
  Schema.Struct({
    query: Schema.optional(
      Schema.String.check(Schema.isMaxLength(300)).annotate({
        description: "Words to match, e.g. 'pull to refresh'.",
      }),
    ),
    tags: Schema.optional(
      Schema.Array(Schema.String.check(Schema.isMaxLength(60)))
        .check(Schema.isMaxLength(6))
        .annotate({
          description: "Tags it must all carry, e.g. ['Swipe', 'Spring Physics'].",
        }),
    ),
    pattern: Schema.optional(
      Schema.String.check(Schema.isMaxLength(60)).annotate({
        description: "One pattern tag, e.g. 'Bottom Sheet' or 'Carousel'.",
      }),
    ),
    app: Schema.optional(
      Schema.String.check(Schema.isMaxLength(80)).annotate({
        description: "App name or part of it, e.g. 'Airbnb'.",
      }),
    ),
    category: Schema.optional(
      Schema.String.check(Schema.isMaxLength(60)).annotate({
        description: "App category, e.g. 'Finance'.",
      }),
    ),
    kind: Schema.optional(
      Schema.Literals(["shot", "appsite", "motion", "any"]).annotate({
        description:
          "shot (phone apps), appsite (websites), motion (brand reels) or any. Default shot and appsite.",
      }),
    ),
    ...Page,
  }),
);

const DesignCatalogGetGuideTool = make(
  "designcatalog_get_guide",
  "Get an interaction or app guide",
  "Read the design guide for one interaction (code) or one app (app): behavior, patterns and implementation checks. Give exactly one of them. detail full adds measurements.",
  Schema.Struct({
    code: Schema.optional(Code),
    app: Schema.optional(
      Schema.String.check(Schema.isMaxLength(80)).annotate({
        description: "App name, e.g. 'Airbnb'. Use instead of code.",
      }),
    ),
    detail: Schema.optional(
      Schema.Literals(["concise", "full"]).annotate({
        description: "concise (default) or full.",
      }),
    ),
  }),
);

const DesignCatalogGetMediaTool = make(
  "designcatalog_get_media",
  "Get recording and screenshot links",
  "Get the watch link, mp4 download, screenshot and guide page for one interaction code. Links only; nothing is fetched.",
  Schema.Struct({ code: Code }),
);

const DesignCatalogListAppsTool = make(
  "designcatalog_list_apps",
  "List apps in the catalog",
  "List catalog apps with category and entry counts, to find an exact app name for search or guide calls.",
  Schema.Struct({
    query: Schema.optional(
      Schema.String.check(Schema.isMaxLength(80)).annotate({
        description: "Words in the name or intro, e.g. 'bank'.",
      }),
    ),
    category: Schema.optional(
      Schema.String.check(Schema.isMaxLength(60)).annotate({
        description: "App category, e.g. 'Travel'.",
      }),
    ),
    limit: Schema.optional(
      Schema.Number.check(Schema.isInt(), Schema.isBetween({ minimum: 1, maximum: 50 })).annotate({
        description: "Most apps, 1 to 50. Default 20.",
      }),
    ),
    offset: Page.offset,
  }),
);

const DesignCatalogListTagsTool = make(
  "designcatalog_list_tags",
  "List tags or categories",
  "List filter tags with counts and groups (Gestures, Patterns, Effects, Elements, Motion), or app categories, for designcatalog_search_interactions.",
  Schema.Struct({
    of: Schema.optional(
      Schema.Literals(["tags", "categories"]).annotate({
        description: "tags (default) or categories.",
      }),
    ),
    group: Schema.optional(
      Schema.Literals(["Gestures", "Patterns", "Effects", "Elements", "Motion", "Other"]).annotate({
        description: "Only this group of tags.",
      }),
    ),
    query: Schema.optional(
      Schema.String.check(Schema.isMaxLength(60)).annotate({
        description: "Only tags containing this, e.g. 'sheet'.",
      }),
    ),
    limit: Schema.optional(
      Schema.Number.check(Schema.isInt(), Schema.isBetween({ minimum: 1, maximum: 100 })).annotate({
        description: "Most tags, 1 to 100. Default 60.",
      }),
    ),
  }),
);

const DesignCatalogRefreshCatalogTool = Tool.make("designcatalog_refresh_catalog", {
  description:
    "Re-download the catalog from GitHub into the local cache (about 20 MB), or with statusOnly report what is cached. The first lookup downloads it by itself, so this is rarely needed.",
  parameters: Schema.Struct({
    statusOnly: Schema.optional(
      Schema.Boolean.annotate({
        description: "True reports the cache with no download. Default false.",
      }),
    ),
  }),
  success: DesignCatalogResult,
  failure: Failure,
  dependencies,
})
  .annotate(Tool.Title, "Refresh the design catalog")
  .annotate(Tool.Readonly, false)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, true)
  .annotate(Tool.OpenWorld, true)
  .annotate(Tool.Strict, true)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.threadsWhileDesignCatalogOn);

export const DesignCatalogToolkit = Toolkit.make(
  DesignCatalogFindPatternsTool,
  DesignCatalogSearchInteractionsTool,
  DesignCatalogGetGuideTool,
  DesignCatalogGetMediaTool,
  DesignCatalogListAppsTool,
  DesignCatalogListTagsTool,
  DesignCatalogRefreshCatalogTool,
);
