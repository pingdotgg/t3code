import { useAtomValue } from "@effect/atom-react";
import { useNavigation, type StaticScreenProps } from "@react-navigation/native";
import { KIN_RETRY } from "@t3tools/client-runtime/kin/kinAnswers";
import { KIN_THIS_PHONE_COPY } from "@t3tools/client-runtime/kin/kinDevice";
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
  type KinRuleRow,
  type KinRulesEditor,
  type KinRulesView,
} from "@t3tools/client-runtime/kin/kinRules";
import { KIN_FORM_DISCARD } from "@t3tools/client-runtime/kin/kinWorkForms";
import { squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import { EnvironmentId, KinOrgId, type KinMemoryRules } from "@t3tools/contracts";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { AsyncResult, Atom } from "effect/reactivity";
import * as Clipboard from "expo-clipboard";
import { useEffect, useState } from "react";
import { AccessibilityInfo, Platform, Pressable, View } from "react-native";

import { AppActivityIndicator } from "../../components/ui/AppActivityIndicator";
import { AppText as Text } from "../../components/ui/AppText";
import { Button } from "../../components/ui/Button";
import * as Dialog from "../../components/ui/Dialog";
import { SymbolView } from "../../components/ui/AppSymbol";
import { EmptyState } from "../../components/ui/EmptyState";
import { ListActionRow } from "../../components/ui/ListActionRow";
import { ListRowLayout } from "../../components/ui/ListRowLayout";
import { ListSection } from "../../components/ui/ListSection";
import { Notice } from "../../components/ui/Notice";
import { RowPressable } from "../../components/ui/RowPressable";
import { useNowMinuteMs } from "../../lib/clock";
import { cn } from "../../lib/cn";
import { appAtomRegistry } from "../../state/atom-registry";
import { useAtomCommand } from "../../state/use-atom-command";
import { SettingsRow } from "../settings/components/SettingsRow";
import {
  KinGateView,
  KinWorkFrame,
  KinWorkTextField,
  useKinAskBeforeDiscard,
} from "./components/KinWorkPieces";
import { kinClient } from "./state/kinClient";
import { useKinGate, useKinHostAt } from "./state/useKinHost";

export type KinRulesParams = { readonly environmentId: string; readonly orgId: string };

interface KinRulesTarget {
  readonly environmentId: EnvironmentId;
  readonly orgId: KinOrgId;
}

const decodeEnvironmentId = Schema.decodeUnknownOption(EnvironmentId);
const decodeOrgId = Schema.decodeUnknownOption(KinOrgId);

type RulesResult = AsyncResult.AsyncResult<KinMemoryRules, unknown>;
// Read only by an owner or co-owner's session; anyone else asks the host nothing.
const noRulesAtom: Atom.Atom<RulesResult> = Atom.make(AsyncResult.initial());

/** Settings' way in, for the owner and co-owners: absent for everyone else. */
export function KinRulesSettingsRow(props: KinRulesTarget) {
  const navigation = useNavigation();
  const allowed = useAtomValue(kinClient.memorySaveRules.permissionAtom(props.environmentId));
  if (!allowed) return null;
  return (
    <SettingsRow
      labelWholeWords
      icon="list.bullet"
      label={KIN_RULES_COPY.title}
      onPress={() => navigation.navigate("KinRules", props)}
    />
  );
}

/** The standing rules every agent follows: the owner and co-owners read and change them. */
export function KinRulesScreen({ route }: StaticScreenProps<KinRulesParams>) {
  const navigation = useNavigation();
  const environmentId = Option.getOrNull(decodeEnvironmentId(route.params.environmentId));
  const orgId = Option.getOrNull(decodeOrgId(route.params.orgId));
  if (environmentId === null || orgId === null)
    return (
      <KinWorkFrame title={KIN_RULES_COPY.title} onBack={() => navigation.goBack()}>
        <EmptyState
          variant="plain"
          title="This link doesn't open anything"
          detail="Open Standing rules from Settings."
        />
      </KinWorkFrame>
    );
  return <KinRulesBody environmentId={environmentId} orgId={orgId} />;
}

function KinRulesBody({ environmentId, orgId }: KinRulesTarget) {
  const navigation = useNavigation();
  const gate = useKinGate(
    kinClient.memorySaveRules.permissionStateAtom(environmentId),
    environmentId,
  );
  const rulesAtom = kinClient.memoryRules({ environmentId, input: { orgId } });
  const result = useAtomValue(gate === null ? rulesAtom : noRulesAtom);
  const saveRules = useAtomCommand(kinClient.memorySaveRules, { reportFailure: false });
  const [edits, setEdits] = useState(KIN_RULES_NO_EDITS);
  const [query, setQuery] = useState("");
  const [editor] = useState(() =>
    createKinRulesEditor({
      orgId,
      device: "phone",
      save: (input) => saveRules({ environmentId, input }),
      update: setEdits,
      refresh: () => appAtomRegistry.refresh(rulesAtom),
    }),
  );
  // What was last read stays up while it is read again, and the draft stays over it.
  const read = kinRulesRead(result);
  // The minute clock moves "Changed just now" on while the screen sits, one render a minute.
  const now = new Date(useNowMinuteMs());
  const host = useKinHostAt(environmentId);
  // The name the host signs the owner's own changes with; a host too old to say keeps the name.
  const myName =
    host._tag === "host" && host.probe._tag === "ready"
      ? (host.probe.orgs.me.find((entry) => entry.orgId === orgId)?.displayName ?? null)
      : null;
  const view = read === null ? null : kinRulesView(read, edits, { now, me: myName });
  // Kept while saving too: a save that fails or finds the rules changed leaves the draft here.
  const guarded = view !== null && view.dirty;
  useKinAskBeforeDiscard(guarded);

  const save = async (confirmed = false) => {
    if (read === null || view === null) return;
    const ask = view.ask;
    if ((await editor.save(read, edits, confirmed)) !== "ask" || ask === null) return;
    Dialog.alert(ask.title, ask.detail, [
      { text: KIN_FORM_DISCARD.keep, style: "cancel" },
      {
        text: ask.action,
        style: "destructive",
        onPress: () => void save(true),
      },
    ]);
  };

  return (
    <KinWorkFrame
      title={KIN_RULES_COPY.title}
      form
      guardBack={guarded}
      showTop={
        view?.problem?.text ??
        view?.replacing?.detail ??
        (view?.changed === null ? null : KIN_RULES_COPY.stale.title)
      }
      onBack={() => navigation.goBack()}
      {...(view?.searchable === true
        ? {
            search: {
              value: query,
              onChangeText: setQuery,
              placeholder: KIN_RULES_COPY.search,
              closeAccessibilityLabel: "Close search",
              clearAccessibilityLabel: "Clear search",
            },
          }
        : {})}
      {...(view === null || !(view.canSave || view.saving)
        ? {}
        : {
            confirm: {
              label: view.saving ? KIN_RULES_COPY.saving : view.saveLabel,
              onPress: () => void save(),
              loading: view.saving,
            },
          })}
    >
      {gate !== null ? (
        <KinGateView
          gate={gate}
          refused={{ title: KIN_RULES_COPY.ownerOnly, detail: KIN_RULES_COPY.ownerOnlyDetail }}
          label={KIN_RULES_COPY.title}
        />
      ) : read === null || view === null ? (
        AsyncResult.isFailure(result) ? (
          <KinRulesLoadFailed result={result} onRetry={() => appAtomRegistry.refresh(rulesAtom)} />
        ) : (
          <View
            className="items-center py-12"
            accessible
            accessibilityRole="progressbar"
            accessibilityLabel={KIN_RULES_COPY.loading}
          >
            <AppActivityIndicator />
          </View>
        )
      ) : (
        <>
          <Text textRole="footnote" className="px-2 text-foreground-muted">
            {view.empty ? KIN_RULES_COPY.empty : KIN_RULES_COPY.purpose}
          </Text>
          {view.replacing === null ? null : (
            <Notice message={`${view.replacing.title}. ${view.replacing.detail}`} />
          )}
          {view.problem === null ? null : (
            <Notice
              message={view.problem.text}
              tone="danger"
              onDismiss={editor.dismissProblem}
              {...(view.problem.kind === "pair_again"
                ? {
                    action: {
                      label: KIN_THIS_PHONE_COPY.title,
                      onPress: () => navigation.navigate("KinThisPhone"),
                    },
                  }
                : {})}
            />
          )}
          {view.changed === null ? null : (
            <KinRulesCurrent
              changed={view.changed}
              onTakeCurrent={() => editor.takeCurrent(read)}
            />
          )}
          <KinRulesList view={view} editor={editor} query={query} />
          {view.tooLarge !== null ? (
            <KinRulesSaid key="too-large" message={view.tooLarge} danger />
          ) : view.status === null ? null : (
            <KinRulesSaid key={view.status} message={view.status} />
          )}
          {view.facts.length === 0 ? null : (
            <Text textRole="footnote" className="px-2 text-foreground-muted">
              {view.facts.join("\n")}
            </Text>
          )}
        </>
      )}
    </KinWorkFrame>
  );
}

/** A rule being written: an existing one by its line, or a new one, over the text it started from. */
type KinRuleEditing = {
  readonly line: number | "new";
  readonly value: string;
  readonly before: string;
};

/**
 * The rules, one per row: a tap writes one in place, its × puts back what was there. Add rule
 * comes first once the list is long enough to search; examples show while nothing is saved.
 */
function KinRulesList(props: {
  readonly view: KinRulesView;
  readonly editor: KinRulesEditor;
  readonly query: string;
}) {
  const { view, editor } = props;
  const held = view.held;
  const [editing, setEditing] = useState<KinRuleEditing | null>(null);
  // Rules added on this visit: until saved, each has a × to take it out again.
  const [added, setAdded] = useState<ReadonlySet<string>>(new Set());
  // While a rule is written, the list stands as it was, so emptying the field never drops its row.
  const rows = editing === null ? view.rows : kinRuleRows(editing.before, held.text);
  const shown = view.searchable ? kinRuleSearch(rows, props.query) : rows;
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
  const field = (line: number | "new") =>
    editing === null || editing.line !== line ? null : (
      <KinWorkTextField
        key={`field-${line}`}
        label={KIN_RULES_COPY.field}
        value={editing.value}
        placeholder={KIN_RULES_COPY.placeholder}
        wraps
        autoFocus
        disabled={view.saving}
        remove={{ label: KIN_RULES_COPY.discardEdit, onPress: discard }}
        onChangeText={(value) => write({ ...editing, value })}
      />
    );
  const addRow =
    editing?.line === "new" ? (
      field("new")
    ) : (
      <ListActionRow
        key="add"
        icon="plus"
        tone="accent"
        label={KIN_RULES_COPY.add}
        disabled={view.saving}
        onPress={() => setEditing({ line: "new", value: "", before: view.text })}
      />
    );
  const addFirst = view.searchable;
  return (
    <>
      <ListSection
        {...(view.editorLabel === KIN_RULES_COPY.title ? {} : { title: view.editorLabel })}
        {...(view.searchable
          ? {
              footer:
                props.query.trim() === ""
                  ? KIN_RULES_COPY.all(rows.length)
                  : shown.length === 0
                    ? KIN_RULES_COPY.noMatch
                    : KIN_RULES_COPY.matching(shown.length, rows.length),
            }
          : {})}
      >
        {addFirst ? addRow : null}
        {shown.map((row) =>
          editing !== null && editing.line === row.line ? (
            <View key={row.line}>
              {field(row.line)}
              <ListActionRow
                icon="trash"
                tone="danger"
                label={KIN_RULES_COPY.remove}
                disabled={view.saving}
                onPress={() => {
                  editor.type(held, kinRuleRemove(editing.before, row.line));
                  setEditing(null);
                }}
              />
            </View>
          ) : (
            <KinRuleRowView
              key={row.line}
              row={row}
              disabled={view.saving}
              onEdit={() => setEditing({ line: row.line, value: row.text, before: view.text })}
              {...(row.fresh && added.has(row.text)
                ? {
                    onDrop: () => {
                      setEditing(null);
                      editor.type(held, kinRuleRemove(view.text, row.line));
                    },
                  }
                : {})}
            />
          ),
        )}
        {addFirst ? null : addRow}
      </ListSection>
      {view.examples.length === 0 ? null : (
        <ListSection title={KIN_RULES_COPY.examples}>
          {view.examples.map((example) => (
            <ListActionRow
              key={example}
              icon="plus"
              label={example}
              labelWholeWords
              accessibilityLabel={KIN_RULES_COPY.addExample(example)}
              disabled={view.saving}
              onPress={() => {
                setAdded(new Set(added).add(example));
                editor.type(held, kinRuleAdd(view.text, example));
              }}
            />
          ))}
        </ListSection>
      )}
    </>
  );
}

/** A rule at rest: a tap writes it; one added since the last save has a × to take it out. */
function KinRuleRowView(props: {
  readonly row: KinRuleRow;
  readonly disabled: boolean;
  readonly onEdit: () => void;
  readonly onDrop?: () => void;
}) {
  const { onDrop } = props;
  return (
    <RowPressable
      accessibilityRole="button"
      accessibilityLabel={KIN_RULES_COPY.edit(props.row.text)}
      disabled={props.disabled}
      onPress={props.onEdit}
      className="bg-grouped-card"
    >
      <ListRowLayout
        label={props.row.text}
        labelWholeWords
        disabled={props.disabled}
        accessory={
          onDrop === undefined ? (
            <SymbolView name="pencil" size={16} tintColorClassName="accent-icon-muted" />
          ) : (
            <Pressable
              accessibilityRole="button"
              accessibilityLabel={KIN_RULES_COPY.drop(props.row.text)}
              hitSlop={12}
              onPress={onDrop}
            >
              <SymbolView
                name="xmark.circle.fill"
                size={18}
                tintColorClassName="accent-icon-muted"
                type="monochrome"
              />
            </Pressable>
          )
        }
      />
    </RowPressable>
  );
}

/**
 * What the editor's last change or save came to, said aloud as it appears: TalkBack hears the live
 * region, VoiceOver the announcement. Keyed by what it says, so a too-large line that only moves
 * by a few bytes while typing is not read again on every key.
 */
function KinRulesSaid(props: { readonly message: string; readonly danger?: boolean }) {
  const [said] = useState(props.message);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- announces the line to VoiceOver through AccessibilityInfo when it appears
  useEffect(() => {
    if (Platform.OS === "ios") AccessibilityInfo.announceForAccessibility(said);
  }, [said]);
  return (
    <Text
      textRole="footnote"
      accessibilityLiveRegion="polite"
      {...(props.danger === true ? { accessibilityRole: "alert" as const } : {})}
      className={cn(
        "px-2",
        props.danger === true ? "text-danger-foreground" : "text-foreground-muted",
      )}
    >
      {props.message}
    </Text>
  );
}

function KinRulesLoadFailed(props: {
  readonly result: AsyncResult.Failure<KinMemoryRules, unknown>;
  readonly onRetry: () => void;
}) {
  const navigation = useNavigation();
  const problem = kinRulesProblem(squashAtomCommandFailure(props.result), "", "phone");
  return (
    <EmptyState
      variant="plain"
      title={KIN_RULES_COPY.loadFailed}
      detail={problem.text.trim()}
      {...(problem.retry
        ? { action: <Button tone="secondary" label={KIN_RETRY} onPress={props.onRetry} /> }
        : problem.kind === "pair_again"
          ? {
              action: (
                <Button
                  tone="secondary"
                  label={KIN_THIS_PHONE_COPY.title}
                  onPress={() => navigation.navigate("KinThisPhone")}
                />
              ),
            }
          : {})}
    />
  );
}

/** After a save found the rules changed: the current rules, to copy from or take. */
function KinRulesCurrent(props: {
  readonly changed: NonNullable<KinRulesView["changed"]>;
  readonly onTakeCurrent: () => void;
}) {
  const [copied, setCopied] = useState(false);
  const empty = props.changed.text.trim() === "";
  return (
    <View className="gap-3">
      <Notice
        message={`${KIN_RULES_COPY.stale.title}. ${KIN_RULES_COPY.stale.detail(props.changed.who)}`}
      />
      <ListSection>
        <View className="gap-1 px-4 py-3">
          <Text textRole="footnote" className="text-foreground-muted">
            {KIN_RULES_COPY.stale.current}
          </Text>
          <Text selectable className="font-sans text-base text-foreground">
            {empty ? KIN_RULES_COPY.stale.emptyCurrent : props.changed.text}
          </Text>
        </View>
      </ListSection>
      <View className="flex-row flex-wrap gap-2 px-2">
        {empty ? null : (
          <Button
            tone="secondary"
            size="compact"
            label={copied ? KIN_RULES_COPY.stale.copied : KIN_RULES_COPY.stale.copy}
            onPress={() =>
              void Clipboard.setStringAsync(props.changed.text).then(() => setCopied(true))
            }
          />
        )}
        <Button
          tone="secondary"
          size="compact"
          label={KIN_RULES_COPY.stale.discard}
          onPress={() =>
            Dialog.alert(KIN_FORM_DISCARD.title, KIN_RULES_COPY.stale.discardDetail, [
              { text: KIN_FORM_DISCARD.keep, style: "cancel" },
              {
                text: KIN_FORM_DISCARD.discard,
                style: "destructive",
                onPress: props.onTakeCurrent,
              },
            ])
          }
        />
      </View>
    </View>
  );
}
