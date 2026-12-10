import { StackActions, useNavigation } from "@react-navigation/native";
import { useAtomValue } from "@effect/atom-react";
import {
  resolveSpaceAskTarget,
  spaceAskActionLabel,
  spaceAskErrorMessage,
  spaceCommentThreadChoices,
  type SpaceAskTarget,
  type SpaceAskTargetMemory,
} from "@t2code/client-runtime/spaces";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t2code/client-runtime/state/runtime";
import type { EnvironmentId, ThreadId } from "@t2code/contracts";
import type {
  SpaceAgentAskAction,
  SpaceBlockId,
  SpaceCommentDispatchMode,
  SpacePageId,
} from "@t2code/contracts/spaces";
import { useGT, useMessages } from "gt-react-native";
import { useEffect, useState } from "react";
import { ScrollView, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { AppText as Text, AppTextInput as TextInput } from "../../components/ui/AppText";
import { ControlPill } from "../../components/ui/ControlPill";
import { ListChoiceRow } from "../../components/ui/ListChoiceRow";
import { ListSection } from "../../components/ui/ListSection";
import { Sheet } from "../../components/ui/Sheet";
import { uuidv4 } from "../../lib/uuid";
import { useProjects, useVisibleThreadShells } from "../../state/entities";
import { spacesEnvironment, useSpacesReadAccess } from "../../state/spaces";
import { useAtomCommand } from "../../state/use-atom-command";
import {
  ASK_LANGUAGE_MAX,
  ASK_PROMPT_MAX,
  ASK_QUICK_ACTIONS,
  askAvailability,
  buildAskInput,
} from "./agentActions";
import { agentPreferences } from "./agentPreferences";

const sameTarget = (left: SpaceAskTarget | null, right: SpaceAskTarget) =>
  left !== null &&
  (left.kind === "thread"
    ? right.kind === "thread" && right.threadId === left.threadId
    : right.kind === "new" && right.projectId === left.projectId);

function AskAgentSheet(props: {
  readonly environmentId: EnvironmentId;
  readonly pageId: SpacePageId;
  readonly blockId: SpaceBlockId | undefined;
  readonly onClose: () => void;
}) {
  const gt = useGT();
  const resolve = useMessages();
  const navigation = useNavigation();
  const insets = useSafeAreaInsets();
  const { environmentId } = props;
  const ask = useAtomCommand(spacesEnvironment.askAgent, { reportFailure: false });
  const shells = useVisibleThreadShells();
  const projects = useProjects();
  const [remembered, setRemembered] = useState<SpaceAskTargetMemory | undefined>(undefined);
  const [choice, setChoice] = useState<SpaceAskTarget | null>(null);
  const [action, setAction] = useState<SpaceAgentAskAction | undefined>(undefined);
  const [language, setLanguage] = useState("");
  const [prompt, setPrompt] = useState("");
  const [mode, setMode] = useState<SpaceCommentDispatchMode>("edit");
  const [query, setQuery] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [sent, setSent] = useState<{ readonly threadId: ThreadId; readonly title: string } | null>(
    null,
  );
  const [attempt, setAttempt] = useState<{ readonly id: string; readonly stamp: string } | null>(
    null,
  );
  const [now] = useState(Date.now);
  // oxlint-disable-next-line t2code/no-unreasoned-state-sync -- Read the remembered session from persisted preferences, which React does not own.
  useEffect(() => {
    let active = true;
    void agentPreferences.readAskTargets().then(
      (targets) => active && setRemembered(targets),
      () => undefined,
    );
    return () => {
      active = false;
    };
  }, []);
  const target = choice ?? resolveSpaceAskTarget({ remembered, shells, projects, environmentId });
  const choices = spaceCommentThreadChoices({ shells, environmentId, query, now }, resolve);
  const environmentProjects = projects.filter(
    (project) =>
      project.environmentId === environmentId && !project.archivedAt && !project.isScratch,
  );
  const request = (requestId: string) =>
    buildAskInput({
      environmentId,
      pageId: props.pageId,
      blockId: props.blockId,
      requestId,
      prompt,
      action,
      language,
      mode,
      target,
    });
  const ready = request("-") !== null;
  const send = async () => {
    const stamp = JSON.stringify(request("-"));
    const requestId = attempt?.stamp === stamp ? attempt.id : uuidv4();
    setAttempt({ id: requestId, stamp });
    const input = request(requestId);
    if (input === null || busy) return;
    setBusy(true);
    setError(null);
    const result = await ask({ environmentId, input });
    setBusy(false);
    if (result._tag === "Success") {
      void agentPreferences.recordAskTarget(environmentId, input.target).catch(() => undefined);
      const title = shells.find((shell) => shell.id === result.value.threadId)?.title ?? "";
      setSent({ threadId: result.value.threadId, title });
      return;
    }
    if (!isAtomCommandInterrupted(result))
      setError(spaceAskErrorMessage(squashAtomCommandFailure(result), resolve));
  };
  return (
    <Sheet title={gt`Ask an agent`} onClose={props.onClose} dismissDisabled={busy}>
      <ScrollView
        className="flex-1 bg-sheet-solid"
        contentContainerClassName="gap-4 p-5"
        contentContainerStyle={{ paddingBottom: insets.bottom + 20 }}
        keyboardShouldPersistTaps="handled"
      >
        {sent ? (
          <>
            <Text accessibilityLiveRegion="polite" className="text-foreground">
              {sent.title ? gt`Sent to ${{ title: sent.title }}` : gt`Sent to the session`}
            </Text>
            <View className="flex-row gap-2">
              <ControlPill
                variant="primary"
                label={gt`Open session`}
                onPress={() => {
                  props.onClose();
                  navigation.dispatch(
                    StackActions.push("Thread", { environmentId, threadId: sent.threadId }),
                  );
                }}
              />
              <ControlPill variant="pill" label={gt`Done`} onPress={props.onClose} />
            </View>
          </>
        ) : (
          <>
            <Text className="text-sm text-foreground-muted">
              {props.blockId === undefined ? gt`About this page` : gt`About the focused block`}
            </Text>
            <View className="flex-row flex-wrap gap-2">
              {ASK_QUICK_ACTIONS.map((candidate) => (
                <ControlPill
                  key={candidate}
                  variant={action === candidate ? "primary" : "pill"}
                  label={spaceAskActionLabel(candidate, resolve)}
                  onPress={() => setAction(action === candidate ? undefined : candidate)}
                />
              ))}
            </View>
            {action === "translate" ? (
              <TextInput
                accessibilityLabel={gt`Language`}
                placeholder={gt`Language`}
                value={language}
                onChangeText={setLanguage}
                maxLength={ASK_LANGUAGE_MAX}
                autoCapitalize="words"
              />
            ) : null}
            <TextInput
              accessibilityLabel={gt`Ask an agent`}
              placeholder={gt`What should the agent do?`}
              value={prompt}
              onChangeText={setPrompt}
              maxLength={ASK_PROMPT_MAX}
              editable={!busy}
              multiline
            />
            <View className="flex-row gap-2">
              <ControlPill
                variant={mode === "edit" ? "primary" : "pill"}
                label={gt`Edit the page`}
                onPress={() => setMode("edit")}
              />
              <ControlPill
                variant={mode === "message" ? "primary" : "pill"}
                label={gt`Just ask`}
                onPress={() => setMode("message")}
              />
            </View>
            <TextInput
              accessibilityLabel={gt`Search sessions`}
              placeholder={gt`Search sessions`}
              value={query}
              onChangeText={setQuery}
              autoCapitalize="none"
              autoCorrect={false}
            />
            <ListSection title={gt`Existing session`}>
              {choices.map((item, index) => (
                <ListChoiceRow
                  key={item.id}
                  label={item.label}
                  selected={sameTarget(target, { kind: "thread", threadId: item.thread.threadId })}
                  separated={index > 0}
                  onPress={() => setChoice({ kind: "thread", threadId: item.thread.threadId })}
                />
              ))}
            </ListSection>
            <ListSection title={gt`New session in`}>
              {environmentProjects.map((project, index) => (
                <ListChoiceRow
                  key={project.id}
                  label={project.title}
                  selected={sameTarget(target, { kind: "new", projectId: project.id })}
                  separated={index > 0}
                  onPress={() => setChoice({ kind: "new", projectId: project.id })}
                />
              ))}
            </ListSection>
            {target === null ? (
              <Text className="text-sm text-foreground-muted">
                {gt`Add a project to start a session.`}
              </Text>
            ) : null}
            {error === null ? null : (
              <Text accessibilityLiveRegion="polite" className="text-sm text-danger-foreground">
                {error}
              </Text>
            )}
            <View className="flex-row">
              <ControlPill
                variant="primary"
                label={busy ? gt`Sending` : gt`Send`}
                disabled={busy || !ready}
                onPress={() => void send()}
              />
            </View>
          </>
        )}
      </ScrollView>
    </Sheet>
  );
}

/** Ask agent pill for an open page; absent on servers that cannot ask, disabled until a draft is saved. */
export function SpacesAskAgentButton(props: {
  readonly environmentId: EnvironmentId;
  readonly pageId: SpacePageId;
  readonly blockId?: SpaceBlockId | undefined;
  readonly dirty: boolean;
  readonly pending: boolean;
}) {
  const gt = useGT();
  const { environmentId } = props;
  const access = useSpacesReadAccess(environmentId);
  const canOperate = useAtomValue(spacesEnvironment.askAgent.permissionAtom(environmentId));
  const [open, setOpen] = useState(false);
  const availability = askAvailability({
    agentAsk: access.capability?.version === 2 && access.capability.features?.agentAsk === true,
    canOperate,
    dirty: props.dirty,
    pending: props.pending,
  });
  if (availability === "unsupported") return null;
  return (
    <>
      <ControlPill
        variant="pill"
        label={gt`Ask agent`}
        disabled={availability !== "ready"}
        onPress={() => setOpen(true)}
      />
      {open ? (
        <AskAgentSheet
          environmentId={environmentId}
          pageId={props.pageId}
          blockId={props.blockId}
          onClose={() => setOpen(false)}
        />
      ) : null}
    </>
  );
}
