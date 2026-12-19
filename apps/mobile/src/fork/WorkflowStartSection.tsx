/* oxlint-disable t3code/no-untranslated-copy -- fork-only mobile Start run stays English outside upstream catalogs (FORK.md) */
// Fork: start a workflow run by hand from the phone, as the CLI and `t3_workflow` do (FORK.md).
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import {
  parseWorkflowStartInput,
  startableWorkflows,
  workflowStartHint,
} from "@t3tools/client-runtime/workflow-start";
import {
  AuthOrchestrationOperateScope,
  type EnvironmentId,
  type WorkflowSummary,
} from "@t3tools/contracts";
import { useNavigation } from "@react-navigation/native";
import { AsyncResult } from "effect/reactivity";
import { useState } from "react";
import { Pressable, TextInput, View } from "react-native";

import { AppText as Text } from "../components/ui/AppText";
import { ControlPill } from "../components/ui/ControlPill";
import { uuidv4 } from "../lib/uuid";
import { serverEnvironment } from "../state/server";
import { useEnvironmentsWithScope } from "../state/session";
import { useAtomCommand } from "../state/use-atom-command";

export interface WorkflowStartTarget {
  readonly environmentId: EnvironmentId;
  readonly label: string;
  readonly workflows: ReadonlyArray<WorkflowSummary>;
}

/** Each connected server's workflows, any of which this session may start now. */
export function WorkflowStartSection(props: {
  readonly targets: ReadonlyArray<WorkflowStartTarget>;
  readonly showServerNames: boolean;
}) {
  const withWorkflows = props.targets.filter((target) => target.workflows.length > 0);
  const operable = useEnvironmentsWithScope(withWorkflows, AuthOrchestrationOperateScope);
  const shown = withWorkflows.filter((target) => operable.has(target.environmentId));
  if (shown.length === 0) return null;
  return (
    <View className="gap-1 pt-4">
      <Text className="px-5 pb-1 font-t3-medium text-xs text-foreground-muted">Start a run</Text>
      {shown.map((target) =>
        startableWorkflows(target.workflows).map((workflow) => (
          <WorkflowStartRow
            key={`${target.environmentId}:${workflow.name}`}
            environmentId={target.environmentId}
            serverLabel={props.showServerNames ? target.label : null}
            workflow={workflow}
          />
        )),
      )}
    </View>
  );
}

function WorkflowStartRow(props: {
  readonly environmentId: EnvironmentId;
  readonly serverLabel: string | null;
  readonly workflow: WorkflowSummary;
}) {
  const navigation = useNavigation();
  const [open, setOpen] = useState(false);
  const [inputText, setInputText] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [starting, setStarting] = useState(false);
  // One key per opened form: a retry after a lost answer is the same run, not a second one.
  const [idempotencyKey, setIdempotencyKey] = useState(() => `client:${uuidv4()}`);
  const start = useAtomCommand(serverEnvironment.startWorkflowRun, {
    label: "workflow start",
    reportFailure: false,
  });

  const submit = () => {
    if (starting) return;
    const parsed = parseWorkflowStartInput(inputText);
    if (!parsed.ok) {
      setError(parsed.error);
      return;
    }
    setStarting(true);
    setError(null);
    void start({
      environmentId: props.environmentId,
      input: { workflow: props.workflow.name, input: parsed.input, idempotencyKey },
    }).then((result) => {
      setStarting(false);
      if (AsyncResult.isFailure(result)) {
        if (isAtomCommandInterrupted(result)) return;
        const failure = squashAtomCommandFailure(result);
        setError(failure instanceof Error ? failure.message : String(failure));
        return;
      }
      setOpen(false);
      setInputText("");
      setIdempotencyKey(`client:${uuidv4()}`);
      if (AsyncResult.isSuccess(result)) {
        navigation.navigate("WorkflowRun", {
          environmentId: props.environmentId,
          runId: result.value.runId,
        });
      }
    });
  };

  const hint = workflowStartHint(props.workflow);
  return (
    <View className="px-5">
      <Pressable
        accessibilityRole="button"
        accessibilityState={{ expanded: open }}
        accessibilityLabel={`Start ${props.workflow.name}`}
        className="flex-row items-center gap-3 py-2.5"
        onPress={() => setOpen(!open)}
      >
        <View className="min-w-0 flex-1">
          <Text className="text-base text-foreground" numberOfLines={1}>
            {props.workflow.name}
          </Text>
          <Text className="text-xs text-foreground-muted" numberOfLines={1}>
            {props.serverLabel === null ? hint : `${props.serverLabel} · ${hint}`}
          </Text>
        </View>
        <Text className="text-sm text-primary">{open ? "Close" : "Start"}</Text>
      </Pressable>
      {open ? (
        <View className="gap-2 pb-3">
          <TextInput
            accessibilityLabel={`Input for ${props.workflow.name}, JSON, optional`}
            value={inputText}
            onChangeText={(text) => {
              setError(null);
              setInputText(text);
            }}
            readOnly={starting}
            multiline
            autoCapitalize="none"
            autoCorrect={false}
            textAlignVertical="top"
            placeholder="Input as JSON (optional)"
            placeholderTextColorClassName="accent-foreground-muted"
            className="min-h-20 rounded-xl border border-border-subtle px-3 py-2 font-sans text-sm text-foreground"
          />
          {error === null ? null : <Text className="text-sm text-danger-foreground">{error}</Text>}
          <View className="flex-row justify-end">
            <ControlPill
              variant="primary"
              label={starting ? "Starting…" : "Start run"}
              disabled={starting}
              onPress={submit}
            />
          </View>
        </View>
      ) : null}
    </View>
  );
}
