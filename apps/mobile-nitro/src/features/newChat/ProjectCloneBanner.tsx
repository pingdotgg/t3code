import { errorDisplayMessage } from "@t3tools/client-runtime/errors";
import { projectCloneProgressSummary } from "@t3tools/client-runtime/contract-labels";
import {
  type AtomCommandResult,
  runAtomCommand,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentProject } from "@t3tools/client-runtime/state/shell";
import { projectCloneDisplayName, type ProjectCloneSnapshot } from "@t3tools/contracts";
import { Text, View } from "react-nitro-renderer";

import { projectEnvironment } from "../../state/projects.ts";
import { appAtomRegistry } from "../../state/registry.ts";
import { sourceControlEnvironment } from "../../state/sourceControl.ts";
import { ActivityIndicator } from "../../ui/ActivityIndicator.tsx";
import { Button } from "../../ui/Button.tsx";
import { useTheme } from "../../ui/theme.ts";
import { alert } from "../../ui/uikit.ts";

async function runCloneAction(
  title: string,
  action: () => Promise<AtomCommandResult<unknown, unknown>>,
): Promise<boolean> {
  const result = await action();
  if (result._tag === "Success") return true;
  const error = squashAtomCommandFailure(result);
  alert(
    title,
    (error instanceof Error ? errorDisplayMessage(error) : null) ?? "An error occurred.",
  );
  return false;
}

/**
 * apps/mobile's ProjectCloneBanner above the new-thread composer: progress and Cancel while the
 * clone runs, then Retry or Remove project once it failed or was cancelled.
 */
export function ProjectCloneBanner(props: {
  readonly clone: ProjectCloneSnapshot;
  readonly project: EnvironmentProject;
  /** After the project is removed, so the draft can leave it. */
  readonly onRemoved: () => void;
}) {
  const theme = useTheme();
  const { clone, project } = props;
  const name = projectCloneDisplayName(clone);
  const ref = { environmentId: project.environmentId, input: { projectId: project.id } };
  const cancel = () =>
    void runCloneAction("Failed to cancel clone", () =>
      runAtomCommand(appAtomRegistry, sourceControlEnvironment.cancelProjectClone, ref, {
        reportFailure: false,
      }),
    );
  const retry = () =>
    void runCloneAction("Failed to retry clone", () =>
      runAtomCommand(appAtomRegistry, sourceControlEnvironment.retryProjectClone, ref, {
        reportFailure: false,
      }),
    );
  const remove = () =>
    void runCloneAction("Failed to remove project", () =>
      runAtomCommand(appAtomRegistry, projectEnvironment.delete, ref, { reportFailure: false }),
    ).then((removed) => {
      if (removed) props.onRemoved();
    });

  if (clone.phase === "running") {
    return (
      <View
        layout={{
          flexDirection: "row",
          alignItems: "center",
          gap: 12,
          padding: 12,
          borderWidth: 1,
        }}
        style={{ background: theme.card, borderColor: theme.border, cornerRadius: 16 }}
      >
        <ActivityIndicator />
        <View layout={{ flex: 1, gap: 2 }}>
          <Text fontSize={14} fontWeight="medium" color={theme.foreground} numberOfLines={1}>
            {`Cloning ${name}`}
          </Text>
          <Text fontSize={12} color={theme.secondary} numberOfLines={1}>
            {projectCloneProgressSummary(clone)}
          </Text>
        </View>
        <Button label="Cancel" compact onPress={cancel} />
      </View>
    );
  }
  const cancelled = clone.phase === "cancelled";
  const foreground = cancelled ? theme.warningForeground : theme.danger;
  return (
    <View
      layout={{ gap: 4, padding: 12, borderWidth: 1 }}
      style={{
        background: cancelled ? theme.warningBackground : theme.dangerBackground,
        borderColor: cancelled ? theme.warningBorder : theme.dangerBorder,
        cornerRadius: 16,
      }}
    >
      <Text fontSize={14} fontWeight="medium" color={foreground} numberOfLines={1}>
        {cancelled ? `Cancelled cloning ${name}` : `Failed to clone ${name}`}
      </Text>
      {clone.error ? (
        <Text fontSize={12} color={theme.danger} numberOfLines={3}>
          {clone.error}
        </Text>
      ) : null}
      <View layout={{ flexDirection: "row", justifyContent: "flex-end", gap: 8, paddingTop: 4 }}>
        <Button label="Remove project" compact onPress={remove} />
        <Button label="Retry" compact onPress={retry} />
      </View>
    </View>
  );
}
