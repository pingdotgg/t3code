import { useMessages, msg, useGT } from "gt-react-native";
import { useState } from "react";
import { View } from "react-native";
import { SpaceBlockId } from "@t2code/contracts/spaces";
import { AppText as Text } from "../../components/ui/AppText";
import { ControlPill } from "../../components/ui/ControlPill";
import * as Dialog from "../../components/ui/Dialog";
import { uuidv4 } from "../../lib/uuid";
import type { MobileCoreBlockKind } from "./editing";
import type { SpacesPageReader } from "./reader";

const choices: readonly { kind: MobileCoreBlockKind; label: string }[] = [
  { kind: "paragraph", label: msg("Add paragraph") },
  { kind: "heading1", label: msg("Add heading 1") },
  { kind: "heading2", label: msg("Add heading 2") },
  { kind: "heading3", label: msg("Add heading 3") },
  { kind: "bulleted_item", label: msg("Add bulleted item") },
  { kind: "numbered_item", label: msg("Add numbered item") },
  { kind: "todo_item", label: msg("Add to-do") },
  { kind: "divider", label: msg("Add divider") },
];

interface CoreBlockProps {
  readonly reader: SpacesPageReader;
  readonly current: () => boolean;
}

export function SpacesCoreBlockControls({ reader, current }: CoreBlockProps) {
  const gt = useGT();

  const resolve = useMessages();
  const [expanded, setExpanded] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const reason = reader.editing.coreAvailability(current);
  const add = async (kind: MobileCoreBlockKind) => {
    setError(null);
    try {
      await reader.editing.insertCore(kind, SpaceBlockId.make(uuidv4()), current);
      setExpanded(false);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : gt`Could not add this block`);
    }
  };
  return (
    <View className="gap-2">
      <ControlPill
        variant="pill"
        label={expanded ? gt`Cancel add block` : gt`Add block at page end`}
        disabled={!expanded && reason !== null}
        onPress={() => setExpanded(!expanded)}
      />
      {expanded ? (
        <View className="flex-row flex-wrap gap-2">
          {choices.map(({ kind, label }) => (
            <ControlPill
              key={kind}
              variant="pill"
              label={resolve(label)}
              disabled={reason !== null}
              onPress={() => void add(kind)}
            />
          ))}
        </View>
      ) : null}
      <Text className="text-sm text-foreground-muted">
        {reason ?? gt`New blocks are added to the local draft. Edit text, then use Save.`}
      </Text>
      {error ? (
        <Text accessibilityRole="alert" className="text-destructive">
          {error}
        </Text>
      ) : null}
    </View>
  );
}

export function SpacesCoreBlockDelete({
  reader,
  current,
  blockId,
}: CoreBlockProps & {
  readonly blockId: SpaceBlockId;
}) {
  const gt = useGT();

  const [error, setError] = useState<string | null>(null);
  const editing = reader.editing;
  if (!editing.canDeleteCoreBlock(blockId)) return null;
  const confirm = () => {
    setError(null);
    let plan: ReturnType<typeof editing.prepareCoreDeletion>;
    try {
      plan = editing.prepareCoreDeletion(blockId, current);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : gt`Could not prepare deletion`);
      return;
    }
    Dialog.confirm({
      title: plan.ids.length > 1 ? gt`Delete this list subtree?` : gt`Delete this block?`,
      message: gt`${{ label: String(plan.label) }}\nRemove ${{ length: String(plan.ids.length) }} block${{ value3: String(plan.ids.length === 1 ? "" : "s") }} from the local draft. Save commits the deletion. Saved content Undo does not restore deleted blocks.`,
      confirmText: gt`Delete from draft`,
      destructive: true,
      onConfirm: async () => {
        try {
          await editing.deleteCore(plan);
        } catch (cause) {
          setError(cause instanceof Error ? cause.message : gt`Could not delete this block`);
        }
      },
    });
  };
  return (
    <View className="gap-1 px-4 pb-3">
      <ControlPill
        variant="pill"
        label={gt`Delete core block`}
        disabled={editing.coreAvailability(current) !== null}
        onPress={confirm}
      />
      {error ? (
        <Text accessibilityRole="alert" className="text-destructive">
          {error}
        </Text>
      ) : null}
    </View>
  );
}
