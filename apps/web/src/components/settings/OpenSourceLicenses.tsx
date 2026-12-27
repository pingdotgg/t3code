import {
  MarkedText,
  translatableMessage,
  thrownErrorMessage,
} from "@t3tools/client-runtime/errors";
import { ChevronRightIcon, SearchIcon } from "lucide-react";
import { useAtomRefresh, useAtomValue } from "@effect/atom-react";
import * as Cause from "effect/Cause";
import * as Schema from "effect/Schema";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HttpClient from "effect/http/HttpClient";
import * as Atom from "effect/reactivity/Atom";
import { getMessages, msg, T, useGT, useMessages, plural, part } from "gt-react";
import { useState } from "react";

import {
  decodeThirdPartyLicenseManifest,
  filterThirdPartyLicenseEntries,
  formatLicenseBundles,
  thirdPartyLicenseEntryKey,
  type ThirdPartyLicenseEntry,
} from "@t3tools/shared/thirdPartyLicenses";

import { Button, InlineButton } from "../ui/button";
import { Collapsible, CollapsiblePanel, CollapsibleTrigger } from "../ui/collapsible";
import { InputGroup, InputGroupAddon, InputGroupInput } from "../ui/input-group";
import { SettingsPageContainer, SettingsSection } from "./settingsLayout";
import { Skeleton } from "../ui/skeleton";
import { SettingsEmpty } from "./SettingsEmpty";
import { SettingsNote } from "./SettingsNote";

class LicenseManifestLoadError extends Schema.TaggedError<LicenseManifestLoadError>()(
  "LicenseManifestLoadError",
  { message: Schema.String, i18nMessage: Schema.optionalKey(MarkedText) },
) {}

// Not keepAlive: a failed load must not stick for the session, so each visit to the page loads
// the manifest again (a static asset the HTTP cache serves).
const licenseManifestAtom = Atom.make(
  Effect.gen(function* () {
    const m = yield* Effect.promise(() => getMessages());
    const response = yield* HttpClient.get(
      `${import.meta.env.BASE_URL.replace(/\/$/, "")}/third-party-licenses.json`,
    );
    if (response.status < 200 || response.status >= 300) {
      return yield* new LicenseManifestLoadError({
        message: m(
          msg`The license manifest request failed with status ${{ status: String(response.status) }}.`,
        ),
      });
    }
    const body = yield* response.json;
    return yield* Effect.try({
      try: () => decodeThirdPartyLicenseManifest(body, m),
      catch: (error) =>
        new LicenseManifestLoadError({
          message:
            error instanceof Error
              ? (thrownErrorMessage(error, m) ?? error.message)
              : m(msg("The license manifest could not load.")),
        }),
    });
  }).pipe(
    Effect.catchTags({
      HttpClientError: (error) =>
        Effect.fail(new LicenseManifestLoadError({ message: error.message })),
    }),
    Effect.timeoutOrElse({
      duration: "30 seconds",
      orElse: () =>
        Effect.fail(
          new LicenseManifestLoadError({
            ...translatableMessage(msg("The license manifest took too long to load.")),
          }),
        ),
    }),
    Effect.provide(FetchHttpClient.layer),
  ),
).pipe(Atom.withLabel("settings:open-source-licenses"));

function LicenseNoticeRow({
  entry,
  open,
  onOpenChange,
}: {
  readonly entry: ThirdPartyLicenseEntry;
  readonly open: boolean;
  readonly onOpenChange: (open: boolean) => void;
}) {
  const gt = useGT();
  const messages = useMessages();
  return (
    <Collapsible open={open} onOpenChange={onOpenChange}>
      <article className="text-sm">
        <div className="-mx-3 flex min-h-10 items-center rounded-lg transition-colors hover:bg-foreground/[0.04]">
          <CollapsibleTrigger className="group flex min-h-10 min-w-0 flex-1 items-center cursor-pointer gap-2.5 rounded-lg px-3 text-start outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring">
            <ChevronRightIcon
              aria-hidden
              className="size-3.5 shrink-0 text-muted-foreground transition-transform duration-200 group-data-panel-open:rotate-90"
            />
            {/* The package name tells rows apart, so it wraps instead of the license line taking its room. */}
            <span className="flex min-w-0 flex-1 flex-col gap-0.5 py-2 @lg/settings-page:flex-row @lg/settings-page:items-baseline @lg/settings-page:gap-2">
              <span className="flex min-w-0 flex-1 items-baseline gap-2">
                <span className="min-w-0 font-medium text-foreground [overflow-wrap:anywhere]">
                  {entry.name}
                </span>
                {entry.version ? (
                  <code className="shrink-0 text-xs text-muted-foreground">{entry.version}</code>
                ) : null}
              </span>
              <span className="text-xs text-muted-foreground @lg/settings-page:max-w-[42%] @lg/settings-page:shrink-0 @lg/settings-page:truncate">
                {entry.license}, {formatLicenseBundles(entry.bundles, messages)}
              </span>
            </span>
          </CollapsibleTrigger>
        </div>
        <CollapsiblePanel>
          {open ? (
            <div className="ps-6 pt-1 pb-4">
              {entry.sourceUrl ? (
                <p className="mb-2 text-xs">
                  <InlineButton
                    aria-label={gt`View project source for ${{ name: entry.name }}`}
                    render={<a href={entry.sourceUrl} rel="noreferrer noopener" target="_blank" />}
                  >
                    <T>View source</T>
                  </InlineButton>
                </p>
              ) : null}
              <pre className="max-w-[76ch] whitespace-pre-wrap break-words font-mono text-xs/5 text-muted-foreground">
                {entry.noticeText}
              </pre>
            </div>
          ) : null}
        </CollapsiblePanel>
      </article>
    </Collapsible>
  );
}

export function OpenSourceLicensesPanel() {
  const gt = useGT();
  const messages = useMessages();
  const result = useAtomValue(licenseManifestAtom);
  const retry = useAtomRefresh(licenseManifestAtom);
  const [query, setQuery] = useState("");
  const [openEntryKey, setOpenEntryKey] = useState<string | null>(null);
  const manifest = result._tag === "Success" ? result.value : null;
  const entries = manifest?.entries ?? [];
  const filteredEntries = filterThirdPartyLicenseEntries(entries, query, messages);
  const errorMessage =
    result._tag === "Failure" && !result.waiting
      ? Option.match(Cause.findErrorOption(result.cause), {
          onNone: () => gt`The license manifest could not load.`,
          onSome: (error) => thrownErrorMessage(error, messages) ?? error.message,
        })
      : null;

  return (
    <SettingsPageContainer>
      <SettingsSection title={gt`Third-party notices`} hideTitle>
        {manifest ? (
          <>
            <div className="flex items-center justify-between gap-4 py-3">
              <InputGroup className="max-w-72">
                <InputGroupAddon>
                  <SearchIcon aria-hidden />
                </InputGroupAddon>
                <InputGroupInput
                  aria-label={gt`Search open-source licenses`}
                  onChange={(event) => setQuery(event.currentTarget.value)}
                  onKeyDown={(event) => {
                    if (event.key !== "Escape" || query === "") return;
                    event.preventDefault();
                    event.stopPropagation();
                    setQuery("");
                  }}
                  placeholder={gt`Search licenses`}
                  size="sm"
                  type="search"
                  value={query}
                />
              </InputGroup>
              <p role="status" className="shrink-0 text-xs text-muted-foreground tabular-nums">
                {filteredEntries.length === entries.length
                  ? gt`${plural(
                      { count: entries.length },
                      {
                        one: part`${{ count: entries.length }} notices`,
                        other: part`${{ count: entries.length }} notices`,
                      },
                    )}`
                  : gt`${{ filtered: String(filteredEntries.length) }} of ${{ total: String(entries.length) }}`}
              </p>
            </div>
            {filteredEntries.length > 0 ? (
              filteredEntries.map((entry) => {
                const entryKey = thirdPartyLicenseEntryKey(entry);
                return (
                  <LicenseNoticeRow
                    key={entryKey}
                    entry={entry}
                    open={openEntryKey === entryKey}
                    onOpenChange={(open) => setOpenEntryKey(open ? entryKey : null)}
                  />
                );
              })
            ) : (
              <SettingsEmpty>
                <T>No licenses match that search.</T>
              </SettingsEmpty>
            )}
          </>
        ) : errorMessage !== null ? (
          <div className="py-3">
            <SettingsNote
              tone="danger"
              title={gt`Open-source notices are unavailable`}
              action={
                <Button size="sm" variant="outline" onClick={retry}>
                  <T>Try again</T>
                </Button>
              }
            >
              {errorMessage}
            </SettingsNote>
          </div>
        ) : (
          Array.from({ length: 8 }, (_, row) => (
            <div key={row} className="flex min-h-10 items-center justify-between gap-6">
              <Skeleton className="h-3.5 w-44" />
              <Skeleton className="h-3 w-24" />
            </div>
          ))
        )}
      </SettingsSection>
    </SettingsPageContainer>
  );
}
