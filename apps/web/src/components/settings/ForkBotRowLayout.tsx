import { useAtomValue } from "@effect/atom-react";
import { ProviderInstanceId } from "@t3tools/contracts";
import { T, msg, useGT, useMessages } from "gt-react";
import { useRef, useState } from "react";

import { updateClientSettings, useClientSettings } from "../../hooks/useSettings";
import { usePrimaryEnvironmentId } from "../../state/environments";
import { sidebarProviderEntriesAtom } from "../Sidebar";
import type { SidebarPointerSensor } from "../Sidebar.pointer";
import { sidebarBotRow } from "../Sidebar.forkBots";
import { SidebarThreadRow } from "../sidebar/SidebarThreadRow";
import {
  FORK_BOT_DEFAULT_STORED_LAYOUT,
  FORK_BOT_ROW_ITEMS,
  forkBotStoredLayout,
  type SidebarRowItemId,
  type SidebarRowLayout,
  isDefaultSidebarRowLayout,
  resolveSidebarRowLayout,
  storedSidebarRowLayout,
} from "../sidebar/sidebarRowLayout";
import { Button } from "../ui/button";
import {
  Dialog,
  DialogClose,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
  DialogTrigger,
} from "../ui/dialog";
import { type ForkRowLayoutTarget, ForkRowLayoutTargetContext } from "./forkRowLayoutTarget";
import { SettingResetButton, SettingsRow } from "./settingsLayout";
import { useSearchableSetting } from "./settingsSearch";
import { SidebarRowLayoutEditor } from "./SidebarRowLayoutRow";
import { previewThreads } from "@t3tools/client-runtime/thread-row-preview-threads";

const BOT_NAME = msg("Bot name");

function saveBotLayout(layout: SidebarRowLayout) {
  updateClientSettings({
    forkBotRowLayoutV2: storedSidebarRowLayout(layout, FORK_BOT_DEFAULT_STORED_LAYOUT),
  });
}

const botItemLabel = (id: SidebarRowItemId) =>
  id === "title" ? BOT_NAME : FORK_BOT_ROW_ITEMS.find((item) => item.id === id)?.label;

/** Settings → Bots → Bot rows: the thread-row editor, on the bot rows' own layout. */
export function ForkBotRowLayoutRow() {
  const gt = useGT();
  const setting = useSearchableSetting();
  const stored = forkBotStoredLayout(useClientSettings((settings) => settings.forkBotRowLayoutV2));
  const isDefault = isDefaultSidebarRowLayout(
    resolveSidebarRowLayout(stored, FORK_BOT_DEFAULT_STORED_LAYOUT),
    FORK_BOT_DEFAULT_STORED_LAYOUT,
  );
  const reset = () => saveBotLayout(resolveSidebarRowLayout({}, FORK_BOT_DEFAULT_STORED_LAYOUT));
  const sensorRef = useRef<SidebarPointerSensor | null>(null);
  const doneRef = useRef<HTMLButtonElement>(null);
  const target: ForkRowLayoutTarget = {
    stored,
    defaults: FORK_BOT_DEFAULT_STORED_LAYOUT,
    save: saveBotLayout,
    label: botItemLabel,
    Preview: BotRowsPreview,
  };
  return (
    <SettingsRow
      {...setting("fork-bot-rows")}
      description={gt`Choose what each bot row in the sidebar shows, and where.`}
      resetAction={
        isDefault ? null : (
          <SettingResetButton ariaLabel={gt`Reset bot rows to default`} onClick={reset} />
        )
      }
      control={
        <Dialog
          onOpenChange={(open) => {
            // The editor stays mounted during the exit transition.
            if (!open) sensorRef.current?.cancel();
          }}
        >
          <DialogTrigger
            render={<Button type="button" variant="outline" size="sm" className="w-full sm:w-40" />}
          >
            <T>Customize</T>
          </DialogTrigger>
          <DialogPopup className="max-w-3xl">
            <DialogHeader>
              <DialogTitle>
                <T>Bot rows</T>
              </DialogTitle>
              <DialogDescription>
                <T>
                  Choose what each bot row shows, and where. A bot sets its asks and status line at
                  the end of every run.
                </T>
              </DialogDescription>
            </DialogHeader>
            <DialogPanel>
              <ForkRowLayoutTargetContext value={target}>
                <SidebarRowLayoutEditor sensorRef={sensorRef} />
              </ForkRowLayoutTargetContext>
            </DialogPanel>
            <DialogFooter variant="bare">
              <Button
                type="button"
                variant="ghost"
                disabled={isDefault}
                onClick={() => {
                  reset();
                  // Reset disables itself, which would drop focus out of the dialog.
                  doneRef.current?.focus();
                }}
              >
                <T>Reset</T>
              </Button>
              <DialogClose render={<Button ref={doneRef} type="button" />}>
                <T>Done</T>
              </DialogClose>
            </DialogFooter>
          </DialogPopup>
        </Dialog>
      }
    />
  );
}

// Sample bots over the editor's sample threads, picked by the state each one is in.
const SAMPLE_BOTS = [
  {
    sample: 1, // waiting on input
    name: msg({ context: "sample bot name" })`Chief of staff`,
    status: msg({ context: "sample bot status line" })`Picker open: 3 invites to confirm`,
    asks: 3,
    due: false,
  },
  {
    sample: 2,
    name: msg({ context: "sample bot name" })`Budget Watch`,
    status: msg({
      context: "sample bot status line",
    })`Two invoices disagree by $212, due Wednesday`,
    asks: 7,
    due: true,
    group: "Finance",
    nextRunHours: 3,
  },
  {
    sample: 0, // running
    name: msg({ context: "sample bot name" })`Expense Organizer`,
    status: msg({ context: "sample bot status line" })`Sorting 38 receipts`,
    asks: 4,
    due: false,
    group: "Finance",
  },
  {
    sample: 6, // failed
    name: msg({ context: "sample bot name" })`Release Watch`,
    status: msg({ context: "sample bot status line" })`Run stopped: no tool access`,
    asks: 0,
    due: false,
  },
  {
    sample: 7,
    name: msg({ context: "sample bot name" })`Docs Gardener`,
    status: msg({ context: "sample bot status line" })`Cleared 22 stale pages. Nothing for you`,
    asks: 0,
    due: false,
    nextRunHours: 20,
  },
] as const;

const noop = () => {};
const EMPTY_PROVIDER_ENTRIES = new Map<string, never>();

function BotRowsPreview(props: { readonly layout: SidebarRowLayout }) {
  const m = useMessages();
  const environmentId = usePrimaryEnvironmentId();
  const providerEntries = useAtomValue(sidebarProviderEntriesAtom);
  const timestampFormat = useClientSettings((settings) => settings.timestampFormat);
  const [now] = useState(() => Date.now());
  if (environmentId === null) return null;
  const entries = providerEntries.get(environmentId) ?? EMPTY_PROVIDER_ENTRIES;
  const samples = previewThreads({
    environmentId,
    providerInstanceId: ProviderInstanceId.make(entries.keys().next().value ?? "codex"),
    resolve: m,
    now,
    random: null,
  });
  const bots = SAMPLE_BOTS.flatMap((spec) => {
    const sample = samples[spec.sample];
    if (sample === undefined) return [];
    const thread = {
      ...sample.thread,
      title: m(spec.name),
      botId: `sample-${spec.sample}`,
      settledOverride: null,
      botReport: {
        asks: spec.asks,
        status: m(spec.status),
        due: spec.due,
        reportedAt: new Date(now).toISOString(),
      },
    };
    const nextRunAt =
      "nextRunHours" in spec ? new Date(now + spec.nextRunHours * 3_600_000).toISOString() : null;
    const group = "group" in spec ? { group: spec.group } : null;
    return [
      {
        thread,
        project: sample.project,
        bot: sidebarBotRow(thread, {
          row: undefined,
          grouping: () => group,
          nextRunAt: () => nextRunAt,
          onToggleGroup: noop,
          onToggleReveal: noop,
        }),
      },
    ];
  });
  return (
    <>
      <div className="text-xs text-muted-foreground">
        <T>Preview</T>
      </div>
      <div className="flex max-h-96 justify-center overflow-y-auto overscroll-contain scrollbar-gutter-both rounded-lg border border-border/60 bg-muted/60 px-4 py-3">
        {/* Clicks and menus stop here, before any row control can act on a sample bot. */}
        <ul
          role="presentation"
          className="flex w-72 max-w-full flex-col rounded-md bg-sidebar p-1 text-sidebar-foreground"
          onClickCapture={(event) => {
            event.preventDefault();
            event.stopPropagation();
          }}
          onContextMenuCapture={(event) => {
            event.preventDefault();
            event.stopPropagation();
          }}
        >
          {bots.map(({ thread, project, bot }) => (
            <SidebarThreadRow
              key={thread.id}
              preview
              thread={thread}
              variant="card"
              layout={props.layout}
              bot={bot}
              variantAction="settle"
              settlementSupported
              snoozeSupported={false}
              pinningSupported={false}
              multiplePullRequestsSupported={false}
              isPinned={false}
              dropVerb={null}
              dragOverPinned={false}
              sweepAction={null}
              snoozeWakeLabelText={null}
              wokeAt={null}
              isActive={false}
              isRouteThread={false}
              readOpensPullRequestsInRightPanel={() => false}
              jumpLabel={null}
              environmentLabel={null}
              environmentMachine="server"
              project={project}
              projectDisplayName={project.title}
              providerEntryByInstanceId={entries}
              timestampFormat={timestampFormat}
              onThreadClick={noop}
              onThreadActivate={noop}
              onStartRename={noop}
              onRenameTitleChange={noop}
              onCommitRename={noop}
              onCancelRename={noop}
              isRenaming={false}
              renamingTitle=""
              onContextMenu={noop}
              onSettle={noop}
              onActionSweepStart={noop}
              onUnsettle={noop}
              onSnooze={noop}
              onUnsnooze={noop}
              onUnpin={noop}
              onAcknowledgeWoke={noop}
            />
          ))}
        </ul>
      </div>
    </>
  );
}
