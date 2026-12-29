import {
  STUDIO_APPS,
  type StudioAppId,
  type StudioPackEntry,
  type StudioPackFormat,
  type StudioTabStatus,
  studioApp,
  studioAppImportsPack,
} from "@t3tools/contracts/studio";
import { suggestStudioCommands } from "@t3tools/shared/studioCommands";
import * as Effect from "effect/Effect";

import type { StudioAutomationInvokeInput } from "../../../studio/StudioAutomationBroker.ts";
import {
  type StudioPackError,
  type StudioPacks,
  studioPackAssetPath,
} from "../../../studio/StudioPacks.ts";
import { type StudioPackSummary, StudioToolError } from "./tools.ts";

type Packs = StudioPacks["Service"];

/** A first call waits this long for a download, then says to call again; the download goes on. */
const INSTALL_WAIT_MS = 40_000;
/** The window fetches a pack of up to a few hundred MiB, maybe through a relay. */
export const PACK_IMPORT_TIMEOUT_MS = 240_000;

/** Under the 10,000-token house budget (CALL-05), like the other Studio results. */
const MAX_LIST_CHARS = 20_000;

const MiB = (bytes: number) => Math.round((bytes / (1024 * 1024)) * 10) / 10;

const refused = (message: string) => new StudioToolError({ reason: "invalid-input", message });

const toToolError = (error: StudioPackError) =>
  error.reason === "unknown-pack"
    ? refused(`${error.message} Find pack ids with studio_list_packs.`)
    : new StudioToolError({
        reason: "unavailable",
        // The mirror's copy itself is wrong, so the same pack fails again.
        message:
          error.reason === "verify" || error.reason === "too-large"
            ? `${error.message} Retrying won't help: choose another pack with studio_list_packs, or tell the user this one is broken.`
            : error.message,
      });

const summary = (listing: {
  readonly entry: StudioPackEntry;
  readonly installed: boolean;
  readonly receivedBytes?: number | undefined;
}): StudioPackSummary => ({
  id: listing.entry.id,
  name: listing.entry.name,
  format: listing.entry.format,
  kind: listing.entry.kind,
  sizeMiB: MiB(listing.entry.sizeBytes),
  licence: listing.entry.licence,
  installed: listing.installed,
  ...(listing.receivedBytes === undefined ? {} : { downloadedMiB: MiB(listing.receivedBytes) }),
  ...(listing.entry.sfzPaths === undefined ? {} : { sfzPaths: listing.entry.sfzPaths }),
});

/** The leading packs whose JSON fits the result budget. */
function fitPacks(packs: ReadonlyArray<StudioPackSummary>): ReadonlyArray<StudioPackSummary> {
  let size = 0;
  const shown: Array<StudioPackSummary> = [];
  for (const pack of packs) {
    size += JSON.stringify(pack).length + 1;
    if (size > MAX_LIST_CHARS) break;
    shown.push(pack);
  }
  return shown;
}

export const listPacks = Effect.fn("StudioTools.listPacks")(function* (
  packs: Packs,
  input: {
    readonly kind?: string | undefined;
    readonly format?: StudioPackFormat | undefined;
    readonly query?: string | undefined;
  },
) {
  const listed = yield* packs.list.pipe(Effect.mapError(toToolError));
  const needle = input.query?.trim().toLowerCase() ?? "";
  const kind = input.kind?.trim().toLowerCase();
  const matching = listed.filter(
    ({ entry }) =>
      (kind === undefined || kind === "" || entry.kind.toLowerCase() === kind) &&
      (input.format === undefined || entry.format === input.format) &&
      (needle === "" ||
        entry.id.toLowerCase().includes(needle) ||
        entry.name.toLowerCase().includes(needle)),
  );
  const shown = fitPacks(matching.map(summary));
  if (shown.length < matching.length) {
    return {
      packs: shown,
      truncated: true,
      next: `Showing ${shown.length} of ${matching.length}. Pass kind, format or query to narrow.`,
    };
  }
  return {
    packs: shown,
    truncated: false,
    ...(matching.length === 0
      ? {
          next: `Nothing matched. Kinds here: ${[...new Set(listed.map(({ entry }) => entry.kind))].join(", ")}.`,
        }
      : {}),
  };
});

// SoundCraft decodes an SFZ instrument into at most 512 MiB; compressed sets this big land near it.
const SFZ_LARGE_ZIP_BYTES = 120 * 2 ** 20;

export const loadNext = (appId: StudioAppId, entry: StudioPackEntry) => {
  const app = studioApp(appId).name;
  const sent = `Sent ${entry.asset} to ${app}'s session assets. Don't import it again to find it: the pack id is not its asset id, so get that with assets.list (studio_run_command)`;
  return entry.format === "sf2"
    ? `${sent}, then play it on an instrument track with soundfont.load {track, asset}.`
    : `${sent}, then load one instrument with sfz.load {track, asset, instrument}, where instrument is one of: ${(entry.sfzPaths ?? []).join(", ")}.${
        entry.sizeBytes > SFZ_LARGE_ZIP_BYTES
          ? " A set this large may not fit in memory: pass max_seconds (e.g. 4) to shorten its samples."
          : ""
      }`;
};

const unknownPack = (listed: ReadonlyArray<{ readonly entry: StudioPackEntry }>, pack: string) => {
  const close = suggestStudioCommands(
    listed.map(({ entry }) => ({ id: entry.id, label: entry.name })),
    pack,
  ).map(({ id }) => id);
  return `There is no instrument pack ${pack.slice(0, 80)}; nothing was downloaded. ${
    close.length > 0
      ? `Close pack ids: ${close.join(", ")}.`
      : "Find pack ids with studio_list_packs."
  }`;
};

/**
 * Installs `pack` on the server, waiting a bounded time, then has the caller's tab of the app
 * that imports it fetch and add it, as a path or attachment import would.
 */
export const openPack = Effect.fn("StudioTools.openPack")(function* <R>(
  packs: Packs,
  threadId: string | null,
  input: {
    readonly appId?: StudioAppId | undefined;
    readonly pack: string;
    readonly import?: boolean | undefined;
    readonly path?: string | undefined;
    readonly attachment?: string | undefined;
    readonly idempotencyKey?: string | undefined;
  },
  /** Sends the `open` and reads the tab status the window answers with. */
  openTab: (
    request: Omit<StudioAutomationInvokeInput, "timeoutMs">,
    appId: StudioAppId,
    timeoutMs: number,
  ) => Effect.Effect<StudioTabStatus, StudioToolError, R>,
) {
  if (input.path !== undefined || input.attachment !== undefined) {
    return yield* refused("Pass one of path, attachment or pack.");
  }
  if (input.import !== true) {
    return yield* refused("pack works only with import: true, adding it to the open document.");
  }
  const listed = yield* packs.list.pipe(Effect.mapError(toToolError));
  const listing = listed.find(({ entry }) => entry.id === input.pack);
  if (listing === undefined) {
    return yield* refused(unknownPack(listed, input.pack));
  }
  const { entry } = listing;
  const appId =
    input.appId ?? STUDIO_APPS.find((app) => studioAppImportsPack(app, entry.asset))?.id;
  if (appId === undefined || !studioAppImportsPack(studioApp(appId), entry.asset)) {
    return yield* refused(
      `${appId === undefined ? "No Studio app" : studioApp(appId).name} can't import ${entry.name}.`,
    );
  }
  const ready = yield* packs.ensure(entry.id, INSTALL_WAIT_MS).pipe(Effect.mapError(toToolError));
  if (ready.status === "installing") {
    return yield* new StudioToolError({
      reason: "installing",
      message: `The server is downloading ${entry.name}: ${MiB(ready.receivedBytes)} of ${MiB(entry.sizeBytes)} MiB so far. Nothing was imported yet. Call studio_open_app again in a minute; the download goes on meanwhile.`,
    });
  }
  const tab = yield* openTab(
    {
      threadId,
      operation: "open",
      appId,
      import: true,
      pack: { id: entry.id, name: entry.asset, path: studioPackAssetPath(entry) },
      ...(input.idempotencyKey === undefined ? {} : { importKey: input.idempotencyKey }),
      // Only into a tab of the caller's already showing the app: never a new or replaced one.
      expectAppId: appId,
    },
    appId,
    PACK_IMPORT_TIMEOUT_MS,
  );
  return { tab, imported: entry.asset, next: loadNext(appId, entry) };
});
