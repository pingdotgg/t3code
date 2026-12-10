import { useAtomValue } from "@effect/atom-react";
import {
  ActivityPayload,
  type ActivitySummary,
  type Bot,
  type BotId,
  type DeskFilter,
  type EnvironmentId,
  type MessageSource,
} from "@t3tools/contracts";
import * as Schema from "effect/Schema";
import { AsyncResult } from "effect/reactivity";
import { useLocale, useMessages } from "gt-react";
import { ChevronDownIcon } from "lucide-react";
import { useId, useState } from "react";

import {
  AlertDialog,
  AlertDialogClose,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogPopup,
  AlertDialogTitle,
} from "../components/ui/alert-dialog";
import { Button } from "../components/ui/button";
import { Input } from "../components/ui/input";
import {
  Select,
  SelectItem,
  SelectPopup,
  SelectTrigger,
  SelectValue,
} from "../components/ui/select";
import { useAtomCommand } from "../state/use-atom-command";
import { botsMessages as copy } from "./messages";
import { botEnvironment } from "./state";

const pageSize = 25;
const isActivityPayload = Schema.is(ActivityPayload);
const sourceLabels = {
  bot_run: copy.activitySourceBotRun,
  thread: copy.activitySourceThread,
  plugin: copy.activitySourcePlugin,
  user: copy.activitySourceUser,
  host: copy.activitySourceHost,
} satisfies Record<MessageSource["kind"], string>;

export function BotActivityView({ environmentId }: { environmentId: EnvironmentId }) {
  const m = useMessages();
  const bots = AsyncResult.getOrElse(
    useAtomValue(botEnvironment.list({ environmentId, input: {} })),
    () => [] as readonly Bot[],
  );
  const [botId, setBotId] = useState<BotId | "">("");
  const [sourceKind, setSourceKind] = useState<MessageSource["kind"] | "">("");
  const [topic, setTopic] = useState("");
  const [since, setSince] = useState("");
  const sinceId = useId();
  const filter: DeskFilter = {
    ...(botId ? { botId } : {}),
    ...(sourceKind ? { sourceKind } : {}),
    ...(topic ? { topic } : {}),
    ...(since ? { since: new Date(`${since}T00:00:00`).toISOString() } : {}),
  };
  const botOptions = [
    { value: "" as const, label: m(copy.activityAllBots) },
    ...bots.map((bot) => ({ value: bot.id, label: bot.name })),
  ];
  const sourceOptions = [
    { value: "" as const, label: m(copy.activityAllSources) },
    ...Object.entries(sourceLabels).map(([kind, label]) => ({
      value: kind as MessageSource["kind"],
      label: m(label),
    })),
  ];
  const topicOptions = [
    { value: "", label: m(copy.activityAllTopics) },
    { value: "refresh.activity", label: "refresh.activity" },
  ];

  return (
    <div className="grid gap-4" data-bot-activity>
      <div className="grid grid-cols-2 gap-3 sm:grid-cols-4">
        <FilterSelect
          label={m(copy.activityBot)}
          items={botOptions}
          value={botId}
          onChange={setBotId}
        />
        <FilterSelect
          label={m(copy.activitySource)}
          items={sourceOptions}
          value={sourceKind}
          onChange={setSourceKind}
        />
        <FilterSelect
          label={m(copy.activityTopic)}
          items={topicOptions}
          value={topic}
          onChange={setTopic}
        />
        <div className="grid min-w-0 gap-1">
          <label htmlFor={sinceId} className="text-xs text-muted-foreground">
            {m(copy.activitySince)}
          </label>
          <Input
            id={sinceId}
            size="sm"
            type="date"
            value={since}
            onChange={(event) => setSince(event.currentTarget.value)}
          />
        </div>
      </div>
      <ActivityResults
        key={JSON.stringify(filter)}
        environmentId={environmentId}
        filter={filter}
        bots={bots}
      />
    </div>
  );
}

function FilterSelect<Value extends string>({
  label,
  items,
  value,
  onChange,
}: {
  label: string;
  items: readonly { value: Value; label: string }[];
  value: Value;
  onChange: (value: Value) => void;
}) {
  return (
    <div className="grid min-w-0 gap-1">
      <span className="text-xs text-muted-foreground">{label}</span>
      <Select items={items} value={value} onValueChange={(next) => next !== null && onChange(next)}>
        <SelectTrigger size="sm" className="min-w-0" aria-label={label}>
          <SelectValue />
        </SelectTrigger>
        <SelectPopup>
          {items.map(({ value, label }) => (
            <SelectItem key={value} value={value}>
              {label}
            </SelectItem>
          ))}
        </SelectPopup>
      </Select>
    </div>
  );
}

function ActivityResults({
  environmentId,
  filter,
  bots,
}: {
  environmentId: EnvironmentId;
  filter: DeskFilter;
  bots: readonly Bot[];
}) {
  const m = useMessages();
  const locale = useLocale();
  const formatTime = new Intl.DateTimeFormat(locale, { dateStyle: "medium", timeStyle: "short" });
  const [history, setHistory] = useState<readonly number[]>([]);
  const beforeSeq = history.at(-1);
  const query = useAtomValue(
    botEnvironment.activityList({
      environmentId,
      input: {
        filter,
        page: { limit: pageSize + 1, ...(beforeSeq === undefined ? {} : { beforeSeq }) },
      },
    }),
  );
  const canUndo = useAtomValue(botEnvironment.activityUndo.permissionAtom(environmentId));
  const items = AsyncResult.getOrElse(query, () => [] as readonly ActivitySummary[]);
  const nextCursor = items.length > pageSize ? items[pageSize - 1]?.seq : undefined;

  return (
    <div>
      {items.length === 0 && (
        <p className="border-t border-border py-5 text-sm text-muted-foreground" aria-live="polite">
          {m(
            query._tag === "Failure"
              ? copy.activityLoadFailed
              : query._tag === "Initial"
                ? copy.loading
                : copy.activityEmpty,
          )}
        </p>
      )}
      <ul className="divide-y divide-border border-t border-border">
        {items.slice(0, pageSize).map((item) => {
          const { source } = item;
          const sourceName =
            source.kind === "bot_run"
              ? (bots.find((bot) => bot.id === source.botId)?.name ?? source.botId)
              : source.kind === "plugin"
                ? source.pluginId
                : source.kind === "thread"
                  ? source.threadId
                  : undefined;
          return (
            <ActivityRow
              key={item.id}
              item={item}
              environmentId={environmentId}
              canUndo={canUndo}
              sourceLabel={[m(sourceLabels[source.kind]), sourceName].filter(Boolean).join(" · ")}
              timeLabel={formatTime.format(new Date(item.createdAt))}
            />
          );
        })}
      </ul>
      {(history.length > 0 || nextCursor !== undefined) && (
        <div className="flex justify-end gap-2 border-t border-border pt-3">
          <Button
            variant="outline"
            size="sm"
            disabled={history.length === 0}
            onClick={() => setHistory((current) => current.slice(0, -1))}
          >
            {m(copy.activityPrevious)}
          </Button>
          <Button
            variant="outline"
            size="sm"
            disabled={nextCursor === undefined}
            onClick={() =>
              nextCursor !== undefined && setHistory((current) => [...current, nextCursor])
            }
          >
            {m(copy.activityNext)}
          </Button>
        </div>
      )}
    </div>
  );
}

function ActivityRow({
  item,
  environmentId,
  canUndo,
  sourceLabel,
  timeLabel,
}: {
  item: ActivitySummary;
  environmentId: EnvironmentId;
  canUndo: boolean;
  sourceLabel: string;
  timeLabel: string;
}) {
  const m = useMessages();
  const id = useId();
  const [expanded, setExpanded] = useState(false);
  const [confirm, setConfirm] = useState(false);
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState<string | null>(null);
  const undo = useAtomCommand(botEnvironment.activityUndo, { reportFailure: false });

  return (
    <li className="grid gap-2 py-3">
      <div className="flex items-start justify-between gap-3">
        <div className="grid min-w-0 justify-items-start gap-1">
          <Button
            variant="ghost"
            size="sm"
            aria-expanded={expanded}
            aria-controls={id}
            onClick={() => setExpanded(!expanded)}
          >
            <ChevronDownIcon className={expanded ? "rotate-180" : undefined} />
            <span className="truncate">{item.summary}</span>
          </Button>
          <div className="flex min-w-0 flex-wrap gap-x-2 gap-y-1 px-2 text-xs text-muted-foreground">
            <span className="break-all">{sourceLabel}</span>
            <time dateTime={item.createdAt}>{timeLabel}</time>
            <span>{item.topic}</span>
          </div>
        </div>
        {item.undone ? (
          <span className="shrink-0 py-1 text-xs font-medium text-muted-foreground">
            {m(copy.activityUndoRequested)}
          </span>
        ) : (
          item.undoable && (
            <Button
              variant="outline"
              size="sm"
              disabled={!canUndo}
              onClick={() => {
                setFailure(null);
                setExpanded(true);
                setConfirm(true);
              }}
            >
              {m(copy.activityUndo)}
            </Button>
          )
        )}
      </div>
      {failure && (
        <p className="px-2 text-sm text-destructive" role="alert">
          {failure}
        </p>
      )}
      <div id={id} hidden={!expanded} className="px-2">
        {expanded && <ActivityBody environmentId={environmentId} messageId={item.id} />}
      </div>
      <AlertDialog open={confirm} onOpenChange={setConfirm}>
        <AlertDialogPopup>
          <AlertDialogHeader>
            <AlertDialogTitle>{m(copy.activityConfirmUndo)}</AlertDialogTitle>
            <AlertDialogDescription>
              {item.summary}
              {confirm && <ActivityUndoHint environmentId={environmentId} messageId={item.id} />}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogClose render={<Button variant="outline" />}>
              {m(copy.cancel)}
            </AlertDialogClose>
            <Button
              variant="destructive"
              disabled={!canUndo || busy}
              onClick={async () => {
                setBusy(true);
                const result = await undo({ environmentId, input: { messageId: item.id } });
                setBusy(false);
                setConfirm(false);
                if (result._tag === "Failure") {
                  setFailure(m(copy.activityUndoFailed));
                }
              }}
            >
              {m(copy.activityUndo)}
            </Button>
          </AlertDialogFooter>
        </AlertDialogPopup>
      </AlertDialog>
    </li>
  );
}

function ActivityBody({
  environmentId,
  messageId,
}: {
  environmentId: EnvironmentId;
  messageId: string;
}) {
  const m = useMessages();
  const result = useAtomValue(botEnvironment.activityGet({ environmentId, input: { messageId } }));
  const item = AsyncResult.getOrElse(result, () => null);
  if (item === null || !isActivityPayload(item.message.payload)) {
    return (
      <p className="text-sm text-muted-foreground">
        {m(result._tag === "Initial" ? copy.loading : copy.activityLoadFailed)}
      </p>
    );
  }
  const payload = item.message.payload;
  return (
    <dl className="grid gap-2 border-s border-border ps-3 text-sm">
      {payload.detail && (
        <div>
          <dt className="text-xs text-muted-foreground">{m(copy.activityDetails)}</dt>
          <dd className="whitespace-pre-wrap break-words">{payload.detail}</dd>
        </div>
      )}
      <div>
        <dt className="text-xs text-muted-foreground">{m(copy.activityBasis)}</dt>
        <dd className="whitespace-pre-wrap break-words">{payload.basis}</dd>
      </div>
      {payload.undo && (
        <div>
          <dt className="text-xs text-muted-foreground">{m(copy.activityUndoHint)}</dt>
          <dd className="whitespace-pre-wrap break-words">{payload.undo.hint}</dd>
        </div>
      )}
    </dl>
  );
}

function ActivityUndoHint({
  environmentId,
  messageId,
}: {
  environmentId: EnvironmentId;
  messageId: string;
}) {
  const result = useAtomValue(botEnvironment.activityGet({ environmentId, input: { messageId } }));
  const payload = AsyncResult.getOrElse(result, () => null)?.message.payload;
  return isActivityPayload(payload) && payload.undo ? (
    <span className="mt-2 block whitespace-pre-wrap">{payload.undo.hint}</span>
  ) : null;
}
