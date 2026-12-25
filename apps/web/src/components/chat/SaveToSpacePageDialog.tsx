import { RegistryContext, useAtomValue } from "@effect/atom-react";
import { T, useGT } from "gt-react";
import { FilePlusIcon } from "lucide-react";
import { useContext, useEffect, useState } from "react";
import {
  spaceSaveToPageModes,
  type SpacePageNavigationTarget,
} from "@t2code/client-runtime/spaces";
import { runAtomCommand } from "@t2code/client-runtime/state/runtime";
import type { EnvironmentId } from "@t2code/contracts/baseSchemas";
import type { ScopedThreadRef } from "@t2code/contracts/environment";
import type { SpaceId, SpacePageSummary } from "@t2code/contracts/spaces";
import { useNavigate } from "@tanstack/react-router";

import { useRightPanelStore } from "~/rightPanelStore";
import { useEnvironment } from "~/state/environments";
import { useEnvironmentQuery, useEnvironmentQueryData } from "~/state/query";
import { useDebouncedValue } from "~/state/queries";
import { spacesEnvironment, useSpacesAvailability } from "~/state/spaces";
import { SpacePageGlyph } from "~/spaces/SpacePageGlyph";
import { saveMessageToSpacePage } from "~/spaces/agent/saveToPage";
import { Button } from "../ui/button";
import {
  Dialog,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "../ui/dialog";
import { Input } from "../ui/input";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import { ToggleGroup, ToggleGroupItem } from "../ui/toggle-group";

const PAGE_ROWS = 8;
const SEARCH_DEBOUNCE_MS = 150;
const SPACE_ROWS = 50;

function usePageChoices(environmentId: EnvironmentId, query: string) {
  const registry = useContext(RegistryContext);
  const features =
    useEnvironment(environmentId)?.serverConfig?.environment.capabilities.spaces?.features;
  const trimmed = query.trim();
  const settled = useDebouncedValue(trimmed, SEARCH_DEBOUNCE_MS);
  const searching = trimmed !== "" && features?.search === true;
  const searchKey = searching && settled === trimmed ? settled : null;
  const [found, setFound] = useState<{
    readonly query: string;
    readonly pages: ReadonlyArray<SpacePageSummary>;
  } | null>(null);
  const prefix = features?.pageLibrary === true;
  // oxlint-disable-next-line t2code/no-unreasoned-state-sync -- Runs the debounced Spaces page search for the open dialog and keeps only its latest answer.
  useEffect(() => {
    if (searchKey === null) return;
    let active = true;
    void runAtomCommand(
      registry,
      spacesEnvironment.search,
      {
        environmentId,
        input: { environmentId, query: searchKey, ...(prefix ? { prefix: true } : {}), limit: 20 },
      },
      { reportFailure: false },
    ).then((result) => {
      if (!active) return;
      const pages = new Map<string, SpacePageSummary>();
      if (result._tag === "Success")
        for (const { page } of result.value.items)
          if (!pages.has(page.id)) pages.set(page.id, page);
      setFound({ query: searchKey, pages: [...pages.values()].slice(0, PAGE_ROWS) });
    });
    return () => {
      active = false;
    };
  }, [registry, environmentId, searchKey, prefix]);
  const recents = useEnvironmentQueryData(
    trimmed === "" && features?.recents === true
      ? spacesEnvironment.recents({ environmentId, input: { environmentId, limit: PAGE_ROWS } })
      : null,
  );
  if (trimmed === "") {
    const pages = new Map<string, SpacePageSummary>();
    for (const { page } of recents?.items ?? []) if (!pages.has(page.id)) pages.set(page.id, page);
    return { pages: [...pages.values()].slice(0, PAGE_ROWS), pending: false };
  }
  return { pages: found?.pages ?? [], pending: searching && found?.query !== settled };
}

function SaveToSpacePageDialog({
  environmentId,
  markdown,
  initialTitle,
  open,
  onClose,
}: {
  readonly environmentId: EnvironmentId;
  readonly markdown: string;
  readonly initialTitle: string;
  readonly open: (target: SpacePageNavigationTarget) => void;
  readonly onClose: () => void;
}) {
  const gt = useGT();
  const modes = spaceSaveToPageModes(
    useEnvironment(environmentId)?.serverConfig?.environment.capabilities.spaces,
  );
  const appendAllowed = useAtomValue(spacesEnvironment.appendBlocks.permissionAtom(environmentId));
  const canCreate = useAtomValue(spacesEnvironment.createPage.permissionAtom(environmentId));
  const [mode, setMode] = useState<"page" | "new">(modes.append ? "page" : "new");
  const [query, setQuery] = useState("");
  const [chosen, setChosen] = useState<SpacePageSummary | null>(null);
  const [title, setTitle] = useState(initialTitle);
  const [spaceId, setSpaceId] = useState<SpaceId | null>(null);
  const [busy, setBusy] = useState(false);
  const choices = usePageChoices(environmentId, query);
  const catalog = useEnvironmentQuery(
    spacesEnvironment.list({ environmentId, input: { environmentId, limit: SPACE_ROWS } }),
  );
  const spaces = catalog.data?.items ?? [];
  const space = spaces.find((item) => item.id === (spaceId ?? catalog.data?.defaultSpaceId));

  const target: Parameters<typeof saveMessageToSpacePage>[0]["target"] | null =
    mode === "page"
      ? chosen !== null && modes.append && appendAllowed
        ? { kind: "page", page: { id: chosen.id, spaceId: chosen.spaceId, title: chosen.title } }
        : null
      : space && modes.create && canCreate
        ? { kind: "new", space, ...(title.trim() === "" ? {} : { title: title.trim() }) }
        : null;
  const save = async () => {
    if (busy || target === null) return;
    setBusy(true);
    const saved = await saveMessageToSpacePage({ environmentId, markdown, target, open });
    setBusy(false);
    if (saved) onClose();
  };

  return (
    <Dialog open onOpenChange={(next) => !next && !busy && onClose()}>
      <DialogPopup className="max-w-lg">
        <DialogHeader>
          <DialogTitle>
            <T>Save to page</T>
          </DialogTitle>
          <DialogDescription>
            <T>Add this answer to a page, or start a new one.</T>
          </DialogDescription>
        </DialogHeader>
        <DialogPanel>
          <div className="flex flex-col gap-3">
            <ToggleGroup
              value={[mode]}
              onValueChange={(value) => {
                const next = value[0];
                if (next === "page" || next === "new") setMode(next);
              }}
              aria-label={gt`Where to save`}
            >
              <ToggleGroupItem value="page" disabled={!modes.append}>
                <T>Add to a page</T>
              </ToggleGroupItem>
              <ToggleGroupItem value="new" disabled={!modes.create}>
                <T>New page</T>
              </ToggleGroupItem>
            </ToggleGroup>
            {mode === "page" ? (
              <>
                <Input
                  autoFocus
                  aria-label={gt`Search pages`}
                  placeholder={gt`Search pages`}
                  value={query}
                  disabled={busy}
                  onChange={(event) => setQuery(event.target.value)}
                />
                <ul
                  className="flex max-h-64 flex-col gap-0.5 overflow-y-auto"
                  aria-label={gt`Pages`}
                >
                  {choices.pages.map((candidate) => (
                    <li key={candidate.id}>
                      <Button
                        variant={chosen?.id === candidate.id ? "secondary" : "ghost"}
                        size="sm"
                        className="w-full justify-start"
                        aria-pressed={chosen?.id === candidate.id}
                        disabled={busy}
                        onClick={() => setChosen(candidate)}
                      >
                        <SpacePageGlyph icon={candidate.icon} />
                        <span className="truncate">{candidate.title || gt`Untitled page`}</span>
                      </Button>
                    </li>
                  ))}
                </ul>
                {choices.pages.length === 0 && !choices.pending ? (
                  <p className="text-muted-foreground text-sm">
                    <T>No pages found.</T>
                  </p>
                ) : null}
              </>
            ) : (
              <>
                <Input
                  autoFocus
                  aria-label={gt`Page title`}
                  placeholder={gt`Untitled page`}
                  value={title}
                  disabled={busy}
                  onChange={(event) => setTitle(event.target.value)}
                />
                {spaces.length > 1 && space ? (
                  <Select
                    value={space.id}
                    onValueChange={(value) => {
                      const next = spaces.find((item) => item.id === value);
                      if (next) setSpaceId(next.id);
                    }}
                    items={spaces.map((item) => ({ value: item.id, label: item.title }))}
                  >
                    <SelectTrigger size="sm" aria-label={gt`Space`} disabled={busy}>
                      <SelectValue />
                    </SelectTrigger>
                    <SelectPopup>
                      {spaces.map((item) => (
                        <SelectItem key={item.id} value={item.id}>
                          {item.title}
                        </SelectItem>
                      ))}
                    </SelectPopup>
                  </Select>
                ) : null}
              </>
            )}
          </div>
        </DialogPanel>
        <DialogFooter>
          <Button variant="ghost" disabled={busy} onClick={onClose}>
            <T>Cancel</T>
          </Button>
          <Button disabled={busy || target === null} onClick={() => void save()}>
            <T>Save</T>
          </Button>
        </DialogFooter>
      </DialogPopup>
    </Dialog>
  );
}

async function pageTitleOf(markdown: string, maxTitleBytes: number): Promise<string> {
  try {
    const { markdownTitle } = await import("@t2code/client-runtime/spaces-markdown");
    return markdownTitle(markdown, maxTitleBytes);
  } catch {
    return "";
  }
}

/** The message action that opens the dialog; absent while streaming or when the server can take neither a new page nor an append. */
export function SaveToSpacePageButton({
  environmentId,
  threadRef,
  text,
}: {
  readonly environmentId: EnvironmentId;
  readonly threadRef: ScopedThreadRef | null;
  readonly text: string;
}) {
  const gt = useGT();
  const navigate = useNavigate();
  const capability = useEnvironment(environmentId)?.serverConfig?.environment.capabilities.spaces;
  const availability = useSpacesAvailability(environmentId);
  const [dialog, setDialog] = useState<{ readonly title: string } | null>(null);
  const modes = spaceSaveToPageModes(capability);
  if (
    capability === undefined ||
    !(modes.create || modes.append) ||
    availability !== "writable" ||
    !text.trim()
  )
    return null;

  const openDialog = () =>
    void pageTitleOf(text, capability.limits.maxTitleBytes).then((title) => setDialog({ title }));
  const openPage = (target: SpacePageNavigationTarget) => {
    if (threadRef) useRightPanelStore.getState().openSpacePage(threadRef, target);
    else
      void navigate({
        to: "/spaces/$environmentId/$spaceId/$pageId",
        params: target,
        search: {},
      });
  };

  return (
    <>
      <SharedTooltipTrigger
        render={
          <Button
            type="button"
            size="xs"
            variant="ghost-muted"
            onClick={openDialog}
            aria-label={gt`Save to page…`}
          />
        }
        label={
          <>
            <T>Save to page…</T>
          </>
        }
      >
        <FilePlusIcon className="size-3" />
      </SharedTooltipTrigger>
      {dialog ? (
        <SaveToSpacePageDialog
          environmentId={environmentId}
          markdown={text}
          initialTitle={dialog.title}
          open={openPage}
          onClose={() => setDialog(null)}
        />
      ) : null}
    </>
  );
}
