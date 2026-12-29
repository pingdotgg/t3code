import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";

import {
  formatApps,
  formatCategories,
  formatMedia,
  formatPatterns,
  formatSearch,
  formatStatus,
  formatTags,
} from "./DesignCatalogFormat.ts";
import {
  DEFAULT_GUIDE_CHARS,
  FULL_GUIDE_CHARS,
  excerptGuide,
  parseGuide,
  renderGuide,
} from "./DesignCatalogGuide.ts";
import {
  findApp,
  findApps,
  findEntry,
  listCategories,
  listTags,
  pickPatterns,
  rankEntries,
} from "./DesignCatalogSearch.ts";
import { DesignCatalogService } from "./DesignCatalogService.ts";
import { DesignCatalogError, type DesignCatalogKind } from "./DesignCatalogTypes.ts";
import { blobUrl } from "./DesignCatalogUrls.ts";

/** What every design catalog tool returns: compact text, and how to go on when it was cut or paged. */
export interface DesignCatalogOutput {
  readonly text: string;
  readonly truncated: boolean;
  readonly next?: string;
}

const REFRESH_WAIT = Duration.seconds(25);
const DEFAULT_LIMIT = 10;
const DEFAULT_APP_LIMIT = 20;
const DEFAULT_TAG_LIMIT = 60;

const paged = (result: { readonly text: string; readonly next?: string }): DesignCatalogOutput => ({
  text: result.text,
  truncated: result.next !== undefined,
  ...(result.next === undefined ? {} : { next: result.next }),
});

export const findPatterns = Effect.fn("DesignCatalog.findPatterns")(function* (input: {
  readonly task: string;
  readonly count?: number | undefined;
}) {
  const service = yield* DesignCatalogService;
  const catalog = yield* service.catalog;
  const picks = pickPatterns(catalog, input.task, input.count ?? 3);
  const detailed = yield* Effect.forEach(
    picks,
    (pick) =>
      service.guide(pick.entry.guide).pipe(
        Effect.map((markdown) =>
          excerptGuide(parseGuide(markdown, catalog.revision, pick.entry.guide)),
        ),
        // A guide that cannot be fetched still leaves the index's own description.
        Effect.orElseSucceed(() => ({ checks: [] as ReadonlyArray<string> })),
        Effect.map((excerpt) => ({
          pick,
          behavior:
            ("behavior" in excerpt ? excerpt.behavior : undefined) ??
            (pick.entry.behavior || pick.entry.summary),
          checks: excerpt.checks,
          guideUrl: blobUrl(catalog.revision, pick.entry.guide),
        })),
      ),
    { concurrency: 3 },
  );
  return {
    text: formatPatterns(input.task, detailed),
    truncated: false,
  } satisfies DesignCatalogOutput;
});

const kindsOf = (kind: string | undefined): ReadonlyArray<DesignCatalogKind> | undefined =>
  kind === undefined
    ? undefined
    : kind === "any"
      ? ["shot", "appsite", "motion"]
      : [kind as DesignCatalogKind];

export const searchInteractions = Effect.fn("DesignCatalog.searchInteractions")(function* (input: {
  readonly query?: string | undefined;
  readonly tags?: ReadonlyArray<string> | undefined;
  readonly pattern?: string | undefined;
  readonly app?: string | undefined;
  readonly category?: string | undefined;
  readonly kind?: string | undefined;
  readonly limit?: number | undefined;
  readonly offset?: number | undefined;
}) {
  const catalog = yield* (yield* DesignCatalogService).catalog;
  const ranked = rankEntries(catalog, { ...input, kinds: kindsOf(input.kind) });
  return paged(
    formatSearch(ranked, { offset: input.offset ?? 0, limit: input.limit ?? DEFAULT_LIMIT }),
  );
});

export const getGuide = Effect.fn("DesignCatalog.getGuide")(function* (input: {
  readonly code?: string | undefined;
  readonly app?: string | undefined;
  readonly detail?: "concise" | "full" | undefined;
}) {
  if ((input.code === undefined) === (input.app === undefined)) {
    return yield* new DesignCatalogError({
      reason: "invalid-input",
      message:
        "Give exactly one of code or app. Find a code with designcatalog_find_patterns or designcatalog_search_interactions, an app name with designcatalog_list_apps.",
    });
  }
  const service = yield* DesignCatalogService;
  const catalog = yield* service.catalog;
  const entry = input.code === undefined ? undefined : findEntry(catalog, input.code);
  const app =
    input.code !== undefined
      ? catalog.apps.find((candidate) => candidate.code === input.code)
      : findApp(catalog, input.app ?? "");
  const guidePath = entry?.guide ?? app?.guide;
  if (guidePath === undefined) {
    return yield* new DesignCatalogError({
      reason: "not-found",
      message:
        input.code === undefined
          ? `No app is named "${(input.app ?? "").slice(0, 60)}". Call designcatalog_list_apps with a query to see the names that exist.`
          : `No entry or app has code ${input.code}. Call designcatalog_search_interactions to find a code.`,
    });
  }
  const markdown = yield* service.guide(guidePath);
  const full = input.detail === "full";
  const rendered = renderGuide(parseGuide(markdown, catalog.revision, guidePath), full);
  const page = blobUrl(catalog.revision, guidePath);
  const limit = full ? FULL_GUIDE_CHARS : DEFAULT_GUIDE_CHARS;
  return {
    text: `${rendered.text}\n\nGuide page: ${page}${
      entry === undefined ? "" : "\nLinks to the recording: designcatalog_get_media"
    }`,
    truncated: rendered.truncated,
    ...(rendered.truncated
      ? {
          next: full
            ? `Cut at ${limit} characters; the guide page has the rest.`
            : "Call again with detail full for every section, up to a larger limit.",
        }
      : {}),
  } satisfies DesignCatalogOutput;
});

export const getMedia = Effect.fn("DesignCatalog.getMedia")(function* (code: string) {
  const catalog = yield* (yield* DesignCatalogService).catalog;
  const entry = findEntry(catalog, code);
  if (entry === undefined) {
    return yield* new DesignCatalogError({
      reason: "not-found",
      message: `No interaction has code ${code}. Call designcatalog_search_interactions to find a code; app codes have no recording.`,
    });
  }
  return {
    text: formatMedia(entry, catalog.revision),
    truncated: false,
  } satisfies DesignCatalogOutput;
});

export const listApps = Effect.fn("DesignCatalog.listApps")(function* (input: {
  readonly query?: string | undefined;
  readonly category?: string | undefined;
  readonly limit?: number | undefined;
  readonly offset?: number | undefined;
}) {
  const catalog = yield* (yield* DesignCatalogService).catalog;
  return paged(
    formatApps(findApps(catalog, input), {
      offset: input.offset ?? 0,
      limit: input.limit ?? DEFAULT_APP_LIMIT,
    }),
  );
});

export const listTagsOrCategories = Effect.fn("DesignCatalog.listTags")(function* (input: {
  readonly of?: "tags" | "categories" | undefined;
  readonly group?: string | undefined;
  readonly query?: string | undefined;
  readonly limit?: number | undefined;
}) {
  const catalog = yield* (yield* DesignCatalogService).catalog;
  if (input.of === "categories") {
    return {
      text: formatCategories(listCategories(catalog)),
      truncated: false,
    } satisfies DesignCatalogOutput;
  }
  return paged(formatTags(listTags(catalog, input), input.limit ?? DEFAULT_TAG_LIMIT));
});

export const refreshCatalog = Effect.fn("DesignCatalog.refreshCatalog")(function* (
  statusOnly: boolean | undefined,
) {
  const service = yield* DesignCatalogService;
  if (statusOnly !== true) yield* service.refresh(REFRESH_WAIT);
  const status = yield* service.status;
  return {
    text: `${statusOnly === true ? "" : "Refreshed. "}${formatStatus(status.catalog, status.guidesCached)}${
      status.refreshing ? "\nA download is running." : ""
    }`,
    truncated: false,
  } satisfies DesignCatalogOutput;
});
