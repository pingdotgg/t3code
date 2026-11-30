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
import { AccessibilityInfo, Platform, View } from "react-native";

import { AppActivityIndicator } from "../../components/ui/AppActivityIndicator";
import { AppText as Text } from "../../components/ui/AppText";
import { Button } from "../../components/ui/Button";
import * as Dialog from "../../components/ui/Dialog";
import { EmptyState } from "../../components/ui/EmptyState";
import { ListSection } from "../../components/ui/ListSection";
import { Notice } from "../../components/ui/Notice";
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
  // The minute clock moves "Kin checked … ago" on while the screen sits, one render a minute.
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
      {...(view === null
        ? {}
        : {
            confirm: {
              label: view.saving ? KIN_RULES_COPY.saving : view.saveLabel,
              onPress: () => void save(),
              loading: view.saving,
              disabled: !view.canSave,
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
          <ListSection>
            <KinWorkTextField
              label={view.editorLabel}
              value={view.text}
              placeholder={KIN_RULES_COPY.placeholder}
              multiline
              disabled={view.saving}
              onChangeText={(text) => editor.type(view.held, text)}
            />
          </ListSection>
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
