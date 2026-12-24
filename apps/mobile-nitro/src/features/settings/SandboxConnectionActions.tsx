import { useAtomValue } from "@effect/atom-react";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { displaySandboxName } from "@t3tools/shared/sandbox/sandboxNames";
import { msg } from "gt-i18n";
import { View } from "nitro-ui-renderer";

import { useMessages } from "../../i18n/messages.ts";
import { sandboxNameScriptAtom } from "../../state/environments.ts";
import { disconnectedSandboxAtom, runSandboxAction } from "../../state/sandbox.ts";
import { Button } from "../../ui/Button.tsx";
import { showAlert } from "../../ui/uikit.ts";

export function useSandboxConnectionActions(environmentId: EnvironmentId) {
  const m = useMessages();
  const target = useAtomValue(disconnectedSandboxAtom(environmentId));
  const script = useAtomValue(sandboxNameScriptAtom);
  if (!target) return [];
  const sandbox = displaySandboxName(target.sandbox.name, script);
  const run = (action: "wake" | "sleep") => {
    void runSandboxAction(environmentId, action, target).catch((error: unknown) =>
      showAlert(
        action === "wake"
          ? m(msg`Could not wake ${{ sandbox }}`)
          : m(msg`Could not put ${{ sandbox }} to sleep`),
        error instanceof Error ? error.message : String(error),
      ),
    );
  };
  const manage = async () => {
    const state = target.sandbox.status === "awake" ? m(msg("Awake")) : m(msg("Asleep"));
    const choice = await showAlert(sandbox, `${target.sandbox.profile} · ${state}`, [
      { title: m(msg("Cancel")), style: "cancel" },
      ...(target.canSleep ? [{ title: m(msg("Sleep")) }] : []),
    ]);
    if (target.canSleep && choice === 1) run("sleep");
  };
  return [
    ...(target.canWake
      ? [
          {
            id: "wake-sandbox",
            icon: "sun.max",
            title: target.waking ? m(msg("Waking…")) : m(msg("Wake sandbox")),
            disabled: target.busy,
            onPress: () => run("wake"),
          },
        ]
      : []),
    {
      id: "manage-sandbox",
      icon: "shippingbox",
      title: m(msg("Manage sandbox")),
      disabled: target.busy,
      onPress: () => void manage(),
    },
  ];
}

export function SandboxConnectionActions(props: { readonly environmentId: EnvironmentId }) {
  const actions = useSandboxConnectionActions(props.environmentId);
  if (actions.length === 0) return null;
  return (
    <View
      layout={{
        flexDirection: "row",
        flexWrap: "wrap",
        justifyContent: "center",
        gap: 4,
        paddingBottom: 8,
      }}
    >
      {actions.map((action) => (
        <Button
          key={action.id}
          compact
          label={action.title}
          tone={action.id === "manage-sandbox" ? "text" : "secondary"}
          disabled={action.disabled}
          onPress={action.onPress}
        />
      ))}
    </View>
  );
}
