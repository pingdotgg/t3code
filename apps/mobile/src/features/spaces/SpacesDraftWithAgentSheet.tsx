import { useAtomValue } from "@effect/atom-react";
import { StackActions, useNavigation } from "@react-navigation/native";
import { useGT, useMessages } from "gt-react-native";
import {
  SPACE_AGENT_ASK_LIMITS,
  type SpacePageSummary,
  type SpaceSummary,
} from "@t2code/contracts/spaces";
import {
  draftPageTitle,
  spaceAskErrorMessage,
  type SpaceAskTargetMemory,
  type SpaceRootReorder,
} from "@t2code/client-runtime/spaces";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t2code/client-runtime/state/runtime";
import type { EnvironmentId, ProjectId } from "@t2code/contracts/baseSchemas";
import type { ModelSelection } from "@t2code/contracts/modelSelection";
import { useEffect, useState } from "react";
import { ScrollView, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { AppText as Text, AppTextInput as TextInput } from "../../components/ui/AppText";
import { ControlPill } from "../../components/ui/ControlPill";
import { ListChoiceRow } from "../../components/ui/ListChoiceRow";
import { ListSection } from "../../components/ui/ListSection";
import { Sheet } from "../../components/ui/Sheet";
import { uuidv4 } from "../../lib/uuid";
import { useProjects } from "../../state/entities";
import { environmentPresentations } from "../../state/presentation";
import { spacesEnvironment } from "../../state/spaces";
import { useAtomCommand } from "../../state/use-atom-command";
import { agentPreferences } from "./agentPreferences";
import {
  draftAskInput,
  draftProjectChoice,
  draftProjects,
  draftWithAgentAvailable,
} from "./draftWithAgent";
import { SpacesAskModelSection } from "./SpacesAskModelSection";
import { startDraft } from "./startDraft";

function DraftWithAgentSheet(props: {
  readonly environmentId: EnvironmentId;
  readonly space: SpaceSummary;
  readonly owner: SpaceRootReorder;
  readonly onClose: () => void;
}) {
  const gt = useGT();
  const resolve = useMessages();
  const { environmentId, space, owner } = props;
  const navigation = useNavigation();
  const insets = useSafeAreaInsets();
  const projects = draftProjects(useProjects(), environmentId);
  const askAgent = useAtomCommand(spacesEnvironment.askAgent, { reportFailure: false });
  const maxTitleBytes =
    useAtomValue(environmentPresentations.presentationAtom(environmentId))?.serverConfig
      ?.environment.capabilities.spaces?.limits.maxTitleBytes ?? 512;
  const [prompt, setPrompt] = useState("");
  const [remembered, setRemembered] = useState<SpaceAskTargetMemory | undefined>();
  const [chosen, setChosen] = useState<ProjectId | null>(null);
  const [model, setModel] = useState<ModelSelection | null>(null);
  const [attempt, setAttempt] = useState<{ readonly id: string; readonly stamp: string } | null>(
    null,
  );
  const [created, setCreated] = useState<SpacePageSummary | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // oxlint-disable-next-line t2code/no-unreasoned-state-sync -- Reads the project this device drafted in last from stored preferences once on open.
  useEffect(() => {
    let active = true;
    void agentPreferences.readAskTargets().then((targets) => {
      if (active) setRemembered(targets);
    });
    return () => {
      active = false;
    };
  }, []);
  const projectId = chosen ?? draftProjectChoice({ remembered, projects, environmentId });
  const input = (page: SpacePageSummary, requestId: string) =>
    draftAskInput({
      environmentId,
      pageId: page.id,
      requestId,
      prompt,
      projectId,
      modelSelection: model,
    });
  const ready = !busy && prompt.trim() !== "" && projectId !== null;
  const send = async () => {
    if (projectId === null) return;
    const stampOf = (pageId: string | null) =>
      JSON.stringify({ pageId, prompt: prompt.trim(), projectId, model });
    const stamp = stampOf(created?.id ?? null);
    const requestId = attempt?.stamp === stamp ? attempt.id : uuidv4();
    setBusy(true);
    setError(null);
    const outcome = await startDraft({
      owner,
      space,
      title: draftPageTitle(prompt, maxTitleBytes),
      created,
      ask: async (page) => {
        const request = input(page, requestId);
        if (request === null) return { status: "failed", message: gt`Add what the page is for.` };
        // The page only exists here, so the attempt's stamp records the page the ask actually used.
        setAttempt({ id: requestId, stamp: stampOf(page.id) });
        const result = await askAgent({ environmentId, input: request });
        if (isAtomCommandInterrupted(result)) return { status: "interrupted" };
        return result._tag === "Success"
          ? { status: "sent" }
          : {
              status: "failed",
              message: spaceAskErrorMessage(squashAtomCommandFailure(result), resolve),
            };
      },
    });
    setBusy(false);
    if (outcome.status === "interrupted") {
      setCreated(outcome.page);
      return;
    }
    if (outcome.status === "failed") {
      if (outcome.page !== null) setCreated(outcome.page);
      setError(outcome.message);
      return;
    }
    void agentPreferences.recordAskTarget(environmentId, { kind: "new", projectId });
    props.onClose();
    navigation.dispatch(
      StackActions.push("SpacesPage", {
        environmentId,
        spaceId: outcome.page.spaceId,
        pageId: outcome.page.id,
      }),
    );
  };
  return (
    <Sheet title={gt`Draft with agent`} onClose={props.onClose} dismissDisabled={busy}>
      <ScrollView
        className="flex-1 bg-sheet-solid"
        contentContainerClassName="gap-4 p-5"
        contentContainerStyle={{ paddingBottom: insets.bottom + 20 }}
        keyboardShouldPersistTaps="handled"
      >
        <TextInput
          accessibilityLabel={gt`What is this page for?`}
          placeholder={gt`What is this page for?`}
          value={prompt}
          onChangeText={setPrompt}
          editable={!busy && created === null}
          maxLength={SPACE_AGENT_ASK_LIMITS.maxPromptChars}
          multiline
        />
        <ListSection title={gt`New session in`}>
          {projects.map((project, index) => (
            <ListChoiceRow
              key={project.id}
              label={project.title}
              selected={projectId === project.id}
              separated={index > 0}
              disabled={busy}
              onPress={() => {
                setChosen(project.id);
                setModel(null);
              }}
            />
          ))}
        </ListSection>
        <SpacesAskModelSection
          environmentId={environmentId}
          projectId={projectId}
          value={model}
          disabled={busy || created !== null}
          onChange={setModel}
        />
        {error === null ? null : (
          <Text accessibilityLiveRegion="polite" className="text-sm text-danger-foreground">
            {created === null
              ? error
              : gt`The page was created, but the agent did not start. ${{ error }}`}
          </Text>
        )}
        <View className="flex-row">
          <ControlPill
            variant="primary"
            label={busy ? gt`Drafting` : created === null ? gt`Draft` : gt`Try again`}
            disabled={!ready}
            onPress={() => void send()}
          />
        </View>
      </ScrollView>
    </Sheet>
  );
}

/** "Draft with agent" beside the template entry; absent when the server cannot take an ask or the grant cannot operate. */
export function SpacesDraftWithAgentButton(props: {
  readonly environmentId: EnvironmentId;
  readonly space: SpaceSummary;
  readonly owner: SpaceRootReorder;
  readonly disabled: boolean;
}) {
  const gt = useGT();
  const capability = useAtomValue(environmentPresentations.presentationAtom(props.environmentId))
    ?.serverConfig?.environment.capabilities.spaces;
  const allowed = useAtomValue(spacesEnvironment.askAgent.permissionAtom(props.environmentId));
  const [open, setOpen] = useState(false);
  if (!draftWithAgentAvailable(capability) || !allowed) return null;
  return (
    <>
      <ControlPill
        variant="pill"
        label={gt`Draft with agent`}
        disabled={props.disabled}
        onPress={() => setOpen(true)}
      />
      {open ? (
        <DraftWithAgentSheet
          environmentId={props.environmentId}
          space={props.space}
          owner={props.owner}
          onClose={() => setOpen(false)}
        />
      ) : null}
    </>
  );
}
