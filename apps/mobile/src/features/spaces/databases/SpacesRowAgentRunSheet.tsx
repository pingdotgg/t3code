import { StackActions, useNavigation } from "@react-navigation/native";
import type { SpaceAskTarget, SpaceRowRunTargetMemory } from "@t2code/client-runtime/spaces";
import { spaceRowRunErrorMessage } from "@t2code/client-runtime/spaces";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t2code/client-runtime/state/runtime";
import type { EnvironmentId, ThreadId } from "@t2code/contracts/baseSchemas";
import type { SpaceDataSourceId, SpacePageId, SpacePropertyId } from "@t2code/contracts/spaces";
import { useGT, useMessages } from "gt-react-native";
import { useEffect, useState } from "react";
import { ScrollView, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { AppText as Text } from "../../../components/ui/AppText";
import { ControlPill } from "../../../components/ui/ControlPill";
import { Sheet } from "../../../components/ui/Sheet";
import { uuidv4 } from "../../../lib/uuid";
import { useProjects, useVisibleThreadShells } from "../../../state/entities";
import { spacesEnvironment } from "../../../state/spaces";
import { useAtomCommand } from "../../../state/use-atom-command";
import { agentPreferences } from "../agentPreferences";
import { SpacesSessionTargetPicker } from "../SpacesSessionTargetPicker";
import { buildRowRunInput, rowRunTarget } from "./rowAgentRun";

/** Starts the button's prompt on one row, in a session or project the person picks. */
export function SpacesRowAgentRunSheet(props: {
  readonly environmentId: EnvironmentId;
  readonly dataSourceId: SpaceDataSourceId;
  readonly pageId: SpacePageId;
  readonly propertyId: SpacePropertyId;
  readonly label: string;
  readonly prompt: string;
  readonly onClose: () => void;
}) {
  const gt = useGT();
  const resolve = useMessages();
  const navigation = useNavigation();
  const insets = useSafeAreaInsets();
  const { environmentId } = props;
  const runRow = useAtomCommand(spacesEnvironment.runRowAgent, { reportFailure: false });
  const shells = useVisibleThreadShells();
  const projects = useProjects();
  // One id per open sheet: a retry after a failure is the same run, a new open is a new one.
  const [requestId] = useState(uuidv4);
  const [remembered, setRemembered] = useState<{
    readonly targets: SpaceRowRunTargetMemory | undefined;
  } | null>(null);
  const [choice, setChoice] = useState<SpaceAskTarget | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [sent, setSent] = useState<{ readonly threadId: ThreadId } | null>(null);
  // oxlint-disable-next-line t2code/no-unreasoned-state-sync -- Read the remembered session from persisted preferences, which React does not own.
  useEffect(() => {
    let active = true;
    const settle = (targets: SpaceRowRunTargetMemory | undefined) => {
      if (active) setRemembered({ targets });
    };
    void agentPreferences.readRowRunTargets().then(settle, () => settle(undefined));
    return () => {
      active = false;
    };
  }, []);
  const target =
    remembered === null
      ? choice
      : rowRunTarget({ choice, remembered: remembered.targets, shells, projects, environmentId });
  const input = buildRowRunInput({
    environmentId,
    dataSourceId: props.dataSourceId,
    pageId: props.pageId,
    propertyId: props.propertyId,
    requestId,
    target,
  });
  const send = async () => {
    if (input === null || busy) return;
    setBusy(true);
    setError(null);
    const result = await runRow({ environmentId, input });
    setBusy(false);
    if (result._tag === "Success") {
      void agentPreferences.recordRowRunTarget(environmentId, input.target).catch(() => undefined);
      setSent({ threadId: result.value.threadId });
      return;
    }
    if (!isAtomCommandInterrupted(result))
      setError(spaceRowRunErrorMessage(squashAtomCommandFailure(result), resolve));
  };
  return (
    <Sheet title={props.label} onClose={props.onClose} dismissDisabled={busy}>
      <ScrollView
        className="flex-1 bg-sheet-solid"
        contentContainerClassName="gap-4 p-5"
        contentContainerStyle={{ paddingBottom: insets.bottom + 20 }}
        keyboardShouldPersistTaps="handled"
      >
        {sent ? (
          <>
            <Text accessibilityLiveRegion="polite" className="text-foreground">
              {gt`Started ${{ label: props.label }}`}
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
            <Text className="text-sm text-foreground-muted" numberOfLines={6}>
              {props.prompt}
            </Text>
            <SpacesSessionTargetPicker
              environmentId={environmentId}
              shells={shells}
              projects={projects}
              target={target}
              onChoose={setChoice}
            />
            {error === null ? null : (
              <Text accessibilityLiveRegion="polite" className="text-sm text-danger-foreground">
                {error}
              </Text>
            )}
            <View className="flex-row">
              <ControlPill
                variant="primary"
                label={busy ? gt`Starting…` : gt`Run`}
                disabled={busy || input === null}
                onPress={() => void send()}
              />
            </View>
          </>
        )}
      </ScrollView>
    </Sheet>
  );
}
