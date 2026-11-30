import { useAtomValue } from "@effect/atom-react";
import {
  KIN_RULES_COPY,
  KIN_RULES_NO_EDITS,
  createKinRulesEditor,
  kinRulesProblem,
  kinRulesRead,
  kinRulesView,
  kinRuleAdd,
  kinRuleRemove,
  kinRuleRows,
  kinRuleSearch,
  kinRuleSet,
  kinRuleText,
  type KinRulesEditor,
  type KinRulesView,
} from "@t3tools/client-runtime/kin/kinRules";
import { KIN_FORM_DISCARD } from "@t3tools/client-runtime/kin/kinWorkForms";
import { squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import type { KinMemoryRules } from "@t3tools/contracts";
import { AsyncResult } from "effect/reactivity";
import { PencilIcon, PlusIcon, Trash2Icon, XIcon } from "lucide-react";
import { useId, useState, type KeyboardEvent } from "react";

import { Button } from "../../components/ui/button";
import { Input } from "../../components/ui/input";
import { Textarea } from "../../components/ui/textarea";
import { namedClipboardTarget, useCopyToClipboard } from "../../hooks/useCopyToClipboard";
import { isMacPlatform } from "../../lib/utils";
import { appAtomRegistry } from "../../rpc/atomRegistry";
import { useAtomCommand } from "../../state/use-atom-command";
import { KinConfirm } from "../KinConfirm";
import { useKinLeaveGuard } from "../KinFormDiscard";
import { useNowMinuteMs } from "../useKinClock";
import { kinClient } from "../kinClient";
import { KinGateView } from "../KinWorkParts";
import { useKinGate, useKinHostAt } from "../useKinHost";
import {
  KinSettingsEmpty,
  KinSettingsLoadFailed,
  KinSettingsLoading,
  KinSettingsPage,
  KinSettingsRow,
  KinSettingsSection,
} from "./KinSettingsLayout";
import type { KinSettingsTarget } from "./kinSettingsTarget";

/** The standing rules every agent follows: the owner and co-owners read and change them. */
export function KinRulesPage(props: KinSettingsTarget) {
  const gate = useKinGate(
    kinClient.memorySaveRules.permissionStateAtom(props.environmentId),
    props.environmentId,
  );
  return gate === null ? (
    <KinRulesBody {...props} />
  ) : (
    <KinGateView
      gate={gate}
      refused={{ title: KIN_RULES_COPY.ownerOnly, detail: KIN_RULES_COPY.ownerOnlyDetail }}
      label={KIN_RULES_COPY.title}
    />
  );
}

function KinRulesBody({ environmentId, orgId }: KinSettingsTarget) {
  const rulesAtom = kinClient.memoryRules({ environmentId, input: { orgId } });
  const result = useAtomValue(rulesAtom);
  const saveRules = useAtomCommand(kinClient.memorySaveRules, { reportFailure: false });
  const [edits, setEdits] = useState(KIN_RULES_NO_EDITS);
  const [editor] = useState(() =>
    createKinRulesEditor({
      orgId,
      device: "browser",
      save: (input) => saveRules({ environmentId, input }),
      update: setEdits,
      refresh: () => appAtomRegistry.refresh(rulesAtom),
    }),
  );
  // The question Save asked, until the owner answers it.
  const [asking, setAsking] = useState<KinRulesView["ask"]>(null);
  // What was last read stays up while it is read again, and the draft stays over it.
  const read = kinRulesRead(result);
  // The minute clock moves "Changed just now" on while the page sits, one render a minute.
  const now = new Date(useNowMinuteMs());
  const host = useKinHostAt(environmentId);
  // The name the host signs the owner's own changes with; a host too old to say keeps the name.
  const myName =
    host._tag === "host" && host.probe._tag === "ready"
      ? (host.probe.orgs.me.find((entry) => entry.orgId === orgId)?.displayName ?? null)
      : null;
  const view = read === null ? null : kinRulesView(read, edits, { now, me: myName });
  const dirty = view?.dirty === true;
  // Leaving with unsaved rules, by Settings' own menu, its close, a link or the tab, asks first.
  const leaveAsk = useKinLeaveGuard(dirty);

  if (read === null || view === null) {
    const problem = AsyncResult.isFailure(result)
      ? kinRulesProblem(squashAtomCommandFailure(result), KIN_RULES_COPY.loadFailed, "browser")
      : null;
    return (
      <KinSettingsPage purpose={KIN_RULES_COPY.purpose}>
        <KinSettingsSection>
          {problem === null ? (
            <KinSettingsLoading rows={4} />
          ) : problem.retry ? (
            <KinSettingsLoadFailed onRetry={() => appAtomRegistry.refresh(rulesAtom)}>
              {problem.text}
            </KinSettingsLoadFailed>
          ) : (
            <KinSettingsEmpty>
              <span role="alert">{problem.text}</span>
            </KinSettingsEmpty>
          )}
        </KinSettingsSection>
      </KinSettingsPage>
    );
  }

  const save = async (confirmed = false) => {
    if ((await editor.save(read, edits, confirmed)) === "ask") setAsking(view.ask);
  };
  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    const mac = isMacPlatform(navigator.platform);
    if (event.key.toLowerCase() !== "s" || !(mac ? event.metaKey : event.ctrlKey)) return;
    event.preventDefault();
    // A held key repeats; only a fresh press is the owner's Save, never one over unseen rules.
    if (event.repeat) return;
    void save();
  };
  return (
    <div className="contents" onKeyDown={onKeyDown}>
      <KinSettingsPage purpose={KIN_RULES_COPY.purpose}>
        {view.changed === null ? null : (
          <KinRulesCurrent changed={view.changed} onTakeCurrent={() => editor.takeCurrent(read)} />
        )}
        <KinRulesEditorSection
          view={view}
          editor={editor}
          held={view.held}
          onSave={() => void save()}
        />
      </KinSettingsPage>
      <KinConfirm
        ask={asking === null ? null : { ...asking, destructive: true }}
        onConfirm={() => void save(true)}
        onClose={() => setAsking(null)}
      />
      {leaveAsk}
    </div>
  );
}

/** A rule being written: an existing one by its line, or a new one, over the text it started from. */
type KinRuleEditing = {
  readonly line: number | "new";
  readonly value: string;
  readonly before: string;
};

/** The rules, one per row, what is known about them, and Save pinned at the foot. */
function KinRulesEditorSection(props: {
  readonly view: KinRulesView;
  readonly editor: KinRulesEditor;
  readonly held: KinMemoryRules;
  readonly onSave: () => void;
}) {
  const { view, editor, held } = props;
  const statusId = useId();
  const [editing, setEditing] = useState<KinRuleEditing | null>(null);
  const [query, setQuery] = useState("");
  // Rules added on this visit: until saved, each has a × to take it out again.
  const [added, setAdded] = useState<ReadonlySet<string>>(new Set());
  const named = view.editorLabel !== KIN_RULES_COPY.title;
  // While a rule is written, the list stands as it was, so emptying the field never drops its row.
  const rows = editing === null ? view.rows : kinRuleRows(editing.before, held.text);
  const shown = view.searchable ? kinRuleSearch(rows, query) : rows;
  const write = (next: KinRuleEditing) => {
    const was = kinRuleText(editing?.value ?? "");
    if (next.line === "new" || added.has(was)) {
      const now = new Set(added);
      now.delete(was);
      now.add(kinRuleText(next.value));
      setAdded(now);
    }
    setEditing(next);
    editor.type(
      held,
      next.line === "new"
        ? kinRuleAdd(next.before, next.value)
        : kinRuleSet(next.before, next.line, next.value),
    );
  };
  const discard = () => {
    if (editing === null) return;
    editor.type(held, editing.before);
    setEditing(null);
  };
  const adding =
    editing?.line === "new" ? (
      <KinRuleField
        editing={editing}
        onWrite={write}
        onDone={() => setEditing(null)}
        onDiscard={discard}
      />
    ) : null;
  const addRow =
    editing?.line === "new" || view.saving ? null : (
      <div className="flex min-h-10 items-center px-2 py-1">
        <Button
          size="xs"
          variant="ghost"
          onClick={() => setEditing({ line: "new", value: "", before: view.text })}
        >
          <PlusIcon />
          {KIN_RULES_COPY.add}
        </Button>
      </div>
    );
  // A long list puts Add rule first, so adding never means scrolling to the end.
  const addFirst = view.searchable;
  return (
    <>
      {view.searchable ? (
        <Input
          type="search"
          aria-label={KIN_RULES_COPY.search}
          placeholder={KIN_RULES_COPY.search}
          value={query}
          onChange={(event) => setQuery(event.currentTarget.value)}
        />
      ) : null}
      <KinSettingsSection
        {...(view.replacing !== null
          ? { title: view.replacing.title }
          : named
            ? { title: view.editorLabel }
            : {})}
        description={
          view.replacing !== null ? (
            <span role="alert">{view.replacing.detail}</span>
          ) : view.empty && editing === null ? (
            KIN_RULES_COPY.empty
          ) : undefined
        }
        problem={view.tooLarge ?? view.problem?.text ?? null}
      >
        {addFirst ? (adding ?? addRow) : null}
        {shown.length === 0 && rows.length > 0 ? (
          <KinSettingsEmpty>{KIN_RULES_COPY.noMatch}</KinSettingsEmpty>
        ) : null}
        {shown.map((row) =>
          editing !== null && editing.line === row.line ? (
            <KinRuleField
              key={row.line}
              editing={editing}
              onWrite={write}
              onDone={() => setEditing(null)}
              onDiscard={discard}
              onRemove={() => {
                editor.type(held, kinRuleRemove(editing.before, row.line));
                setEditing(null);
              }}
            />
          ) : (
            <KinSettingsRow
              key={row.line}
              title={row.text}
              wrap
              control={
                view.saving ? null : (
                  <>
                    <Button
                      size="icon-sm"
                      variant="ghost"
                      aria-label={KIN_RULES_COPY.edit(row.text)}
                      onClick={() =>
                        setEditing({ line: row.line, value: row.text, before: view.text })
                      }
                    >
                      <PencilIcon />
                    </Button>
                    {row.fresh && added.has(row.text) ? (
                      <Button
                        size="icon-sm"
                        variant="ghost"
                        aria-label={KIN_RULES_COPY.drop(row.text)}
                        onClick={() => editor.type(held, kinRuleRemove(view.text, row.line))}
                      >
                        <XIcon />
                      </Button>
                    ) : null}
                  </>
                )
              }
            />
          ),
        )}
        {addFirst ? null : (adding ?? addRow)}
      </KinSettingsSection>
      {view.searchable ? (
        <p className="px-1 text-xs text-muted-foreground">
          {query.trim() === ""
            ? KIN_RULES_COPY.all(rows.length)
            : KIN_RULES_COPY.matching(shown.length, rows.length)}
        </p>
      ) : null}
      {view.examples.length === 0 || view.saving ? null : (
        <KinSettingsSection title={KIN_RULES_COPY.examples}>
          {view.examples.map((example) => (
            <KinSettingsRow
              key={example}
              title={example}
              wrap
              control={
                <Button
                  size="icon-sm"
                  variant="ghost"
                  aria-label={KIN_RULES_COPY.addExample(example)}
                  onClick={() => {
                    setAdded(new Set(added).add(example));
                    editor.type(held, kinRuleAdd(view.text, example));
                  }}
                >
                  <PlusIcon />
                </Button>
              }
            />
          ))}
        </KinSettingsSection>
      )}
      {/* Held at the foot of Settings' scroller, so Save stays in reach however long the list. */}
      <div className="sticky bottom-0 z-10 -mt-6 flex min-h-8 items-center justify-end gap-3 border-t bg-background py-2">
        <p id={statusId} role="status" className="min-w-0 flex-1 text-xs text-muted-foreground">
          {view.status ?? view.facts[0] ?? null}
        </p>
        {/* Shown only with something to save, so an untouched page offers no dead button. */}
        {view.canSave || view.saving ? (
          <Button
            size="sm"
            disabled={view.saving}
            aria-describedby={statusId}
            onClick={() => {
              setEditing(null);
              props.onSave();
            }}
          >
            {view.saving ? KIN_RULES_COPY.saving : view.saveLabel}
          </Button>
        ) : null}
      </div>
    </>
  );
}

/** One rule's field, in its row: Enter keeps it, Esc or × puts back what was there. */
function KinRuleField(props: {
  readonly editing: KinRuleEditing;
  readonly onWrite: (next: KinRuleEditing) => void;
  readonly onDone: () => void;
  readonly onDiscard: () => void;
  readonly onRemove?: () => void;
}) {
  const { editing } = props;
  return (
    <div className="flex min-h-12 items-center gap-2 px-3 py-2">
      <div className="min-w-0 flex-1">
        <Input
          autoFocus
          aria-label={KIN_RULES_COPY.field}
          placeholder={KIN_RULES_COPY.placeholder}
          value={editing.value}
          onChange={(event) => props.onWrite({ ...editing, value: event.currentTarget.value })}
          onKeyDown={(event) => {
            if (event.key === "Enter") {
              event.preventDefault();
              props.onDone();
            } else if (event.key === "Escape") {
              // The field's own Esc: Settings stays open.
              event.preventDefault();
              event.stopPropagation();
              props.onDiscard();
            }
          }}
        />
      </div>
      <Button
        size="icon-sm"
        variant="ghost"
        aria-label={KIN_RULES_COPY.discardEdit}
        onClick={props.onDiscard}
      >
        <XIcon />
      </Button>
      {props.onRemove === undefined ? null : (
        <Button
          size="icon-sm"
          variant="ghost-destructive"
          aria-label={KIN_RULES_COPY.remove}
          onClick={props.onRemove}
        >
          <Trash2Icon />
        </Button>
      )}
    </div>
  );
}

/** After a save found the rules changed: the current rules, read-only, to copy from or take. */
function KinRulesCurrent(props: {
  readonly changed: NonNullable<KinRulesView["changed"]>;
  readonly onTakeCurrent: () => void;
}) {
  const { copyToClipboard, isCopied } = useCopyToClipboard({
    target: namedClipboardTarget(KIN_RULES_COPY.stale.current),
  });
  const [discarding, setDiscarding] = useState(false);
  const empty = props.changed.text.trim() === "";
  return (
    <KinSettingsSection
      plain
      title={KIN_RULES_COPY.stale.title}
      description={<span role="alert">{KIN_RULES_COPY.stale.detail(props.changed.who)}</span>}
    >
      {empty ? (
        <p className="px-1 text-sm text-muted-foreground">{KIN_RULES_COPY.stale.emptyCurrent}</p>
      ) : (
        <Textarea
          aria-label={KIN_RULES_COPY.stale.current}
          readOnly
          rows={8}
          value={props.changed.text}
        />
      )}
      <div className="flex flex-wrap items-center justify-end gap-2 pt-1">
        {empty ? null : (
          <Button size="sm" variant="outline" onClick={() => copyToClipboard(props.changed.text)}>
            {isCopied ? KIN_RULES_COPY.stale.copied : KIN_RULES_COPY.stale.copy}
          </Button>
        )}
        <Button size="sm" variant="outline" onClick={() => setDiscarding(true)}>
          {KIN_RULES_COPY.stale.discard}
        </Button>
      </div>
      <KinConfirm
        ask={
          discarding
            ? {
                title: KIN_FORM_DISCARD.title,
                detail: KIN_RULES_COPY.stale.discardDetail,
                action: KIN_FORM_DISCARD.discard,
                cancel: KIN_FORM_DISCARD.keep,
                destructive: true,
              }
            : null
        }
        onConfirm={props.onTakeCurrent}
        onClose={() => setDiscarding(false)}
      />
    </KinSettingsSection>
  );
}
