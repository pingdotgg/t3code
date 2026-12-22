import { useAtomValue } from "@effect/atom-react";
import { errorDisplayMessage } from "@t3tools/client-runtime/errors";
import { isProjectFileAlreadyThere } from "@t3tools/client-runtime/state/projects";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentId } from "@t3tools/contracts";
import { proposedPlanTitle, stripDisplayedPlanMarkdown } from "@t3tools/shared/proposedPlanText";
import { useMessages, useGT } from "gt-react-native";

import { useRef, useState, type ReactNode } from "react";
import { View } from "react-native";

import { AppText as Text } from "../../components/ui/AppText";
import { Button } from "../../components/ui/Button";
import * as Dialog from "../../components/ui/Dialog";
import { projectEnvironment } from "../../state/projects";
import { useAtomCommand } from "../../state/use-atom-command";
import { CopyTextButton } from "./CopyTextButton";

export function ProposedPlanCard(props: {
  readonly environmentId: EnvironmentId;
  readonly workspaceRoot: string | null | undefined;
  readonly markdown: string;
  readonly renderMarkdown: (text: string) => ReactNode;
}) {
  const m = useMessages();
  const gt = useGT();
  const canWrite = useAtomValue(projectEnvironment.writeFile.permissionAtom(props.environmentId));
  const writeFile = useAtomCommand(projectEnvironment.writeFile, { reportFailure: false });
  const inFlight = useRef(false);
  const [saving, setSaving] = useState(false);
  const [lastPath, setLastPath] = useState("plan.md");
  const contents = `${props.markdown.trimEnd()}\n`;

  const save = async (path: string, replaceExisting = false) => {
    const relativePath = path.trim();
    if (!canWrite || !props.workspaceRoot || inFlight.current) return;
    if (!relativePath) {
      Dialog.alert(gt`Enter a workspace path`);
      return;
    }
    inFlight.current = true;
    setSaving(true);
    setLastPath(relativePath);
    const result = await writeFile({
      environmentId: props.environmentId,
      input: {
        cwd: props.workspaceRoot,
        relativePath,
        contents,
        createOnly: !replaceExisting,
      },
    }).finally(() => {
      inFlight.current = false;
      setSaving(false);
    });
    if (result._tag === "Success") {
      Dialog.alert(gt`Plan saved to workspace`, result.value.relativePath);
    } else if (!isAtomCommandInterrupted(result)) {
      const error = squashAtomCommandFailure(result);
      if (isProjectFileAlreadyThere(error)) {
        void Dialog.confirm({
          title: gt`Replace ${{ path: relativePath }}?`,
          message: gt`The workspace already has a file with other contents at this path. They will be lost.`,
          confirmText: gt({ context: "verb, replaces a file" })`Replace`,
          destructive: true,
          onConfirm: () => void save(relativePath, true),
        });
        return;
      }
      Dialog.alert(gt`Could not save plan`, errorDisplayMessage(error, m) ?? String(error));
    }
  };

  return (
    <View className="mb-3 gap-3 rounded-[20px] border border-border bg-card-alt p-4">
      <View className="flex-row items-center gap-2">
        <Text accessibilityRole="header" className="flex-1 font-t3-bold text-base text-foreground">
          {proposedPlanTitle(props.markdown) ?? gt`Proposed plan`}
        </Text>
        <CopyTextButton accessibilityLabel={gt`Copy plan`} text={contents} />
      </View>
      {props.renderMarkdown(stripDisplayedPlanMarkdown(props.markdown))}
      <View className="flex-row">
        <Button
          label={saving ? gt`Saving...` : gt`Save to workspace`}
          tone="secondary"
          disabled={!canWrite || !props.workspaceRoot || saving}
          onPress={() =>
            Dialog.prompt({
              title: gt`Save plan to workspace`,
              message: gt`Enter a path relative to the thread's workspace.`,
              initialValue: lastPath,
              confirmText: gt({ context: "verb, confirm button" })`Save`,
              onConfirm: (path) => void save(path),
            })
          }
        />
      </View>
    </View>
  );
}
