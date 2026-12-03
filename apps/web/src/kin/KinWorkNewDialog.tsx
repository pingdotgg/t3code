import { kinNow } from "@t3tools/client-runtime/kin/kinNow";
import { KIN_WORK_COPY } from "@t3tools/client-runtime/kin/kinWorkChanges";
import {
  KIN_WORK_NEW_COPY,
  KIN_WORK_NOTES_MAX,
  createKinWorkActions,
  KIN_WORK_REPEAT,
  kinRepeatText,
  kinSameRepeat,
  kinWorkAssignees,
  kinWorkDayOf,
  kinWorkDueLabel,
  kinWorkDraftCheck,
  kinWorkDraftHint,
  kinWorkDraftHolder,
  kinWorkDraftWords,
  kinWorkPrincipalKey,
  kinWorkTitleCount,
  kinWorkTitleTooLong,
  type KinWorkDraft,
} from "@t3tools/client-runtime/kin/kinWork";
import { useAtomValue } from "@effect/atom-react";
import { kinAccessMeAtom } from "@t3tools/client-runtime/kin/kinAccess";
import {
  KIN_SHORT_FORMS,
  kinNewTaskChoices,
  kinShortFormFold,
  kinTaskProjectsAllowed,
} from "@t3tools/client-runtime/kin/kinWorkClients";
import { KIN_PEOPLE_PICKER } from "@t3tools/client-runtime/kin/kinWorkList";
import {
  KIN_TASK_WITH,
  kinTaskWith,
  kinTaskWithChoices,
  kinTaskWithout,
} from "@t3tools/client-runtime/kin/kinTaskRecord";
import { KIN_WORK_ALSO_ON_MAX, type KinRecordKey } from "@t3tools/contracts";
import { CalendarIcon, ChevronsUpDownIcon, PlusIcon, XIcon } from "lucide-react";
import { useId, useState } from "react";

import { weekStartsOn } from "../timestampFormat";
import { Alert, AlertDescription } from "../components/ui/alert";
import { Button } from "../components/ui/button";
import {
  Dialog,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "../components/ui/dialog";
import { Input } from "../components/ui/input";
import { Label } from "../components/ui/label";
import { Menu, MenuPopup, MenuTrigger } from "../components/ui/menu";
import {
  Select,
  SelectItem,
  SelectPopup,
  SelectTrigger,
  SelectValue,
} from "../components/ui/select";
import { Calendar } from "../components/ui/calendar";
import { Popover, PopoverPopup, PopoverTrigger } from "../components/ui/popover";
import { Textarea } from "../components/ui/textarea";
import { Toggle, ToggleGroup } from "../components/ui/toggle-group";
import { randomUUID } from "../lib/utils";
import { connectionAtomRuntime } from "../connection/runtime";
import { useAtomCommand } from "../state/use-atom-command";
import { KinAvatar } from "./KinAvatar";
import { kinClient } from "./kinClient";
import { KinPeoplePickerMenu } from "./KinPeoplePicker";
import { KinPlaceCombobox } from "./KinPlaceCombobox";
import { KinWorkSection } from "./KinWorkParts";
import { type KinWorkChoices, type KinWorkDirectory, type KinWorkTarget } from "./useKinWork";

const NONE = "none";

/** A short form: what, who and when. Anything longer is better said to a lead in chat. */
export function KinWorkNewDialog(
  props: KinWorkTarget & {
    readonly directory: KinWorkDirectory;
    /** The clients and projects it can go under; null on a host without them. */
    readonly choices: KinWorkChoices | null;
    /** Where the form starts: blank, or already about a client or a project. */
    readonly start: KinWorkDraft;
    readonly onAdded: (key: KinRecordKey) => void;
    readonly onClose: () => void;
  },
) {
  const { environmentId, orgId } = props;
  const { orgs, people, joined, invited, names } = props.directory;
  const create = useAtomCommand(kinClient.workCreate, { reportFailure: false });
  const assign = useAtomCommand(kinClient.workAssign, { reportFailure: false });
  const [actions] = useState(() =>
    createKinWorkActions({
      orgId,
      create: (input) => create({ environmentId, input }),
      assign: (input) => assign({ environmentId, input }),
      reread: () => undefined,
    }),
  );
  // One id for the form's life: trying again after a dropped answer never adds a second task.
  const [requestId] = useState(randomUUID);
  const [today] = useState(() => kinWorkDayOf(kinNow()));
  const [dueOpen, setDueOpen] = useState(false);
  const [draft, setDraft] = useState<KinWorkDraft>(props.start);
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  const titleId = useId();
  const titleCountId = useId();
  const dueId = useId();
  const notesId = useId();
  const fromId = useId();
  const assignees = kinWorkAssignees({
    orgs,
    orgId,
    people,
    joined,
    invited,
    names,
    current: null,
  });
  const everyone = [...assignees.people, ...assignees.leads];
  const mine = assignees.people[0]?.key ?? "";
  const ownerKey = draft.owner === null ? mine : kinWorkPrincipalKey(draft.owner);
  const holder = everyone.find((row) => row.key === ownerKey);
  const checked = kinWorkDraftCheck(draft);
  const hint = kinWorkDraftHint(draft, names);
  const words = kinWorkDraftWords(draft);
  const titleCount = kinWorkTitleCount(draft.title);
  const me = useAtomValue(kinAccessMeAtom(connectionAtomRuntime, environmentId));
  const choices = props.choices === null ? null : kinNewTaskChoices(props.choices, me);
  // Repeats, with, client, project and notes wait under More; it opens on what the form started with.
  const fold = kinShortFormFold("task", {
    absent: [
      ...(choices === null || (choices.clients.length === 0 && draft.party === null)
        ? (["client"] as const)
        : []),
      ...(choices === null || (choices.projects.length === 0 && draft.project === null)
        ? (["project"] as const)
        : []),
    ],
  });
  const [moreOpen, setMoreOpen] = useState(
    props.start.party !== null ||
      props.start.project !== null ||
      (props.start.alsoOn ?? []).length > 0,
  );

  const save = async () => {
    if (busy) return;
    if (!checked.ok) return setProblem(checked.problem);
    setBusy(true);
    setProblem(null);
    const outcome = await actions.add(checked.input, requestId);
    setBusy(false);
    if (outcome.ok) props.onAdded(outcome.item.key);
    else setProblem(outcome.problem);
  };

  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open && !busy) props.onClose();
      }}
    >
      <DialogPopup className="max-w-lg">
        <form
          className="contents"
          onSubmit={(event) => {
            event.preventDefault();
            void save();
          }}
        >
          <DialogHeader>
            <DialogTitle>{words.title}</DialogTitle>
          </DialogHeader>
          <DialogPanel>
            <div className="flex flex-col gap-4">
              <div className="flex flex-col gap-1.5">
                <Label htmlFor={titleId}>{words.titleLabel}</Label>
                <Input
                  id={titleId}
                  value={draft.title}
                  autoComplete="off"
                  autoFocus
                  aria-describedby={titleCount === null ? undefined : titleCountId}
                  aria-invalid={kinWorkTitleTooLong(draft.title) || undefined}
                  onChange={(event) => setDraft({ ...draft, title: event.target.value })}
                />
                {titleCount === null ? null : (
                  <p
                    id={titleCountId}
                    className={
                      kinWorkTitleTooLong(draft.title)
                        ? "text-xs text-destructive-foreground tabular-nums"
                        : "text-xs text-muted-foreground tabular-nums"
                    }
                  >
                    {titleCount}
                  </p>
                )}
              </div>
              <div className="grid gap-4 sm:grid-cols-2">
                <div className="flex flex-col gap-1.5">
                  <Label>{KIN_WORK_NEW_COPY.ownerLabel}</Label>
                  <Menu>
                    <MenuTrigger
                      render={
                        <Button
                          type="button"
                          variant="outline"
                          aria-label={`${KIN_WORK_NEW_COPY.ownerLabel}: ${holder?.name ?? "You"}`}
                        />
                      }
                    >
                      {holder === undefined ? null : <KinAvatar avatar={holder.avatar} size="xs" />}
                      <span className="min-w-0 flex-1 truncate text-start">
                        {holder?.name ?? "You"}
                      </span>
                      <ChevronsUpDownIcon />
                    </MenuTrigger>
                    <MenuPopup align="start">
                      <KinPeoplePickerMenu
                        choices={assignees}
                        me={names.me}
                        agentLine={KIN_PEOPLE_PICKER.agentStarts}
                        onPick={(picked) =>
                          setDraft(
                            kinWorkDraftHolder(
                              draft,
                              picked.key === mine ? null : picked.principal,
                              names.me,
                            ),
                          )
                        }
                      />
                    </MenuPopup>
                  </Menu>
                </div>
                <div className="flex flex-col gap-1.5">
                  <Label id={dueId}>{KIN_WORK_NEW_COPY.dueLabel}</Label>
                  <Popover open={dueOpen} onOpenChange={setDueOpen}>
                    <PopoverTrigger
                      render={<Button type="button" variant="outline" aria-labelledby={dueId} />}
                    >
                      <CalendarIcon aria-hidden />
                      <span className="min-w-0 flex-1 truncate text-start">
                        {draft.due === null
                          ? KIN_WORK_COPY.pickDate
                          : kinWorkDueLabel(draft.due, kinNow())}
                      </span>
                    </PopoverTrigger>
                    <PopoverPopup align="start">
                      <Calendar
                        mode="single"
                        {...(weekStartsOn === undefined ? {} : { weekStartsOn })}
                        selected={
                          draft.due === null ? undefined : new Date(`${draft.due}T00:00:00`)
                        }
                        defaultMonth={
                          draft.due === null
                            ? new Date(`${today}T00:00:00`)
                            : new Date(`${draft.due}T00:00:00`)
                        }
                        disabled={{ before: new Date(`${today}T00:00:00`) }}
                        onSelect={(date) => {
                          setDueOpen(false);
                          setDraft({
                            ...draft,
                            due: date === undefined ? null : kinWorkDayOf(date),
                          });
                        }}
                      />
                      {draft.due === null ? null : (
                        <Button
                          type="button"
                          variant="ghost"
                          size="sm"
                          onClick={() => {
                            setDueOpen(false);
                            setDraft({ ...draft, due: null });
                          }}
                        >
                          {KIN_WORK_COPY.noDate}
                        </Button>
                      )}
                    </PopoverPopup>
                  </Popover>
                </div>
              </div>
              {hint === null ? null : <p className="text-xs text-muted-foreground">{hint}</p>}
              <KinWorkSection
                title={KIN_SHORT_FORMS.more}
                fold={{ summary: fold.moreLine, open: moreOpen, onOpenChange: setMoreOpen }}
              >
                <div className="flex flex-col gap-4">
                  <div className="flex flex-col gap-1.5">
                    <Label>{KIN_WORK_REPEAT.label}</Label>
                    <Select
                      value={
                        KIN_WORK_REPEAT.choices.find((choice) =>
                          kinSameRepeat(choice.rule, draft.repeat),
                        )?.label ?? NONE
                      }
                      onValueChange={(value) =>
                        setDraft({
                          ...draft,
                          repeat:
                            KIN_WORK_REPEAT.choices.find((choice) => choice.label === value)
                              ?.rule ?? null,
                        })
                      }
                    >
                      <SelectTrigger className="w-full min-w-0" aria-label={KIN_WORK_REPEAT.label}>
                        <SelectValue>
                          {draft.repeat === null
                            ? KIN_WORK_REPEAT.never
                            : kinRepeatText(draft.repeat)}
                        </SelectValue>
                      </SelectTrigger>
                      <SelectPopup alignItemWithTrigger={false}>
                        <SelectItem value={NONE}>{KIN_WORK_REPEAT.never}</SelectItem>
                        {KIN_WORK_REPEAT.choices.map((choice) => (
                          <SelectItem key={choice.label} value={choice.label}>
                            {choice.label}
                          </SelectItem>
                        ))}
                      </SelectPopup>
                    </Select>
                  </div>
                  <KinWorkNewWith
                    draft={draft}
                    choices={kinTaskWithChoices(assignees, {
                      owner: holder?.principal ?? draft.owner,
                      alsoOn: draft.alsoOn,
                    })}
                    names={names}
                    me={names.me}
                    onChange={setDraft}
                  />
                  {draft.repeat === null || problem !== null ? null : (
                    <p className="text-xs text-muted-foreground">
                      {draft.due === null ? KIN_WORK_REPEAT.needsDue : KIN_WORK_REPEAT.note}
                    </p>
                  )}
                  {choices === null ? null : (
                    <div className="grid gap-4 sm:grid-cols-2">
                      {choices.clients.length === 0 && draft.party === null ? null : (
                        <KinPlaceCombobox
                          target={{ environmentId, orgId }}
                          noun="client"
                          label={KIN_WORK_NEW_COPY.clientLabel}
                          value={draft.party}
                          choices={choices.clients}
                          // A deal belongs to its client: another client leaves it.
                          onChange={(party) => setDraft({ ...draft, party, deal: null })}
                        />
                      )}
                      {choices.projects.length === 0 && draft.project === null ? null : (
                        <KinPlaceCombobox
                          target={{ environmentId, orgId }}
                          noun="project"
                          label={KIN_WORK_NEW_COPY.projectLabel}
                          value={draft.project}
                          choices={choices.projects}
                          only={kinTaskProjectsAllowed(me)}
                          onChange={(project) => setDraft({ ...draft, project })}
                        />
                      )}
                    </div>
                  )}
                  {choices === null || draft.party === null ? null : (
                    <div className="flex flex-col gap-1.5">
                      <Label>{KIN_WORK_NEW_COPY.sideLabel}</Label>
                      <ToggleGroup
                        aria-label={KIN_WORK_NEW_COPY.sideLabel}
                        value={draft.side === null ? [] : [draft.side]}
                        onValueChange={(value) => {
                          // Neither pressed is a plain task about the client, not an obligation.
                          const side = value[0];
                          setDraft({
                            ...draft,
                            side: side === "ours" || side === "theirs" ? side : null,
                          });
                        }}
                      >
                        <Toggle value="ours">{KIN_WORK_NEW_COPY.sideOurs}</Toggle>
                        <Toggle value="theirs">{KIN_WORK_NEW_COPY.sideTheirs}</Toggle>
                      </ToggleGroup>
                    </div>
                  )}
                  {draft.deal == null || draft.party === null ? null : (
                    <p className="text-sm text-muted-foreground">
                      {KIN_WORK_NEW_COPY.dealLabel}: {draft.deal.title}
                    </p>
                  )}
                  {draft.party === null || draft.side === null ? null : (
                    <div className="flex flex-col gap-1.5">
                      <Label htmlFor={fromId}>{KIN_WORK_NEW_COPY.fromLabel}</Label>
                      <Input
                        id={fromId}
                        value={draft.from ?? ""}
                        maxLength={280}
                        placeholder={KIN_WORK_NEW_COPY.fromPlaceholder}
                        onChange={(event) => setDraft({ ...draft, from: event.target.value })}
                      />
                    </div>
                  )}
                  <div className="flex flex-col gap-1.5">
                    <Label htmlFor={notesId}>{KIN_WORK_NEW_COPY.notesLabel}</Label>
                    <Textarea
                      id={notesId}
                      rows={3}
                      value={draft.notes}
                      maxLength={KIN_WORK_NOTES_MAX}
                      placeholder={KIN_WORK_NEW_COPY.notesPlaceholder}
                      onChange={(event) => setDraft({ ...draft, notes: event.target.value })}
                    />
                  </div>
                </div>
              </KinWorkSection>
              {problem === null ? null : (
                <Alert variant="error">
                  <AlertDescription>{problem}</AlertDescription>
                </Alert>
              )}
            </div>
          </DialogPanel>
          <DialogFooter>
            <Button type="button" variant="outline" disabled={busy} onClick={props.onClose}>
              Cancel
            </Button>
            <Button type="submit" disabled={draft.title.trim() === "" || busy} aria-busy={busy}>
              {KIN_WORK_NEW_COPY.submit}
            </Button>
          </DialogFooter>
        </form>
      </DialogPopup>
    </Dialog>
  );
}

/** "+ With" under the holder: who else is on the new task, picked from the holder's own list. */
function KinWorkNewWith(props: {
  readonly draft: KinWorkDraft;
  readonly choices: ReturnType<typeof kinTaskWithChoices>;
  readonly names: KinWorkDirectory["names"];
  readonly me: KinWorkDirectory["names"]["me"];
  readonly onChange: (draft: KinWorkDraft) => void;
}) {
  const { draft, choices } = props;
  const alsoOn = draft.alsoOn ?? [];
  const shown = kinTaskWith({ item: { alsoOn }, names: props.names, edit: true, change: true });
  const full = alsoOn.length >= KIN_WORK_ALSO_ON_MAX;
  return (
    <div className="flex flex-wrap items-center gap-x-3 gap-y-1.5 text-sm">
      {shown.people.map((who) => (
        <span key={who.key} className="flex min-w-0 items-center gap-1.5">
          <KinAvatar avatar={who.avatar} size="xs" />
          <span className="truncate text-foreground">{who.name}</span>
          <Button
            type="button"
            size="icon-xs"
            variant="ghost-muted"
            aria-label={KIN_TASK_WITH.remove(who.name)}
            onClick={() =>
              props.onChange({ ...draft, alsoOn: kinTaskWithout({ alsoOn }, who.principal) })
            }
          >
            <XIcon />
          </Button>
        </span>
      ))}
      <Menu>
        <MenuTrigger render={<Button type="button" size="xs" variant="ghost" />}>
          <PlusIcon />
          {KIN_TASK_WITH.label}
        </MenuTrigger>
        <MenuPopup align="start">
          {full ? (
            <p className="max-w-64 px-2 py-1.5 text-xs text-muted-foreground">
              {KIN_TASK_WITH.full}
            </p>
          ) : (
            <KinPeoplePickerMenu
              choices={choices}
              me={props.me}
              agentLine={null}
              onPick={(picked) =>
                props.onChange({ ...draft, alsoOn: [...alsoOn, picked.principal] })
              }
            />
          )}
        </MenuPopup>
      </Menu>
    </div>
  );
}
