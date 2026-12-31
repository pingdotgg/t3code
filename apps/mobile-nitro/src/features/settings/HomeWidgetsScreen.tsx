import { useAtomValue } from "@effect/atom-react";
import { errorDisplayMessage } from "@t3tools/client-runtime/errors";
import {
  isAtomCommandInterrupted,
  runAtomCommand,
  atomCommandFailureMessage,
} from "@t3tools/client-runtime/state/runtime";
import { AuthOrchestrationOperateScope } from "@t3tools/contracts/auth";
import type { HomeWidget } from "@t3tools/contracts/homeWidget";
import * as Cause from "effect/Cause";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { msg } from "gt-i18n";
import { Text, View } from "nitro-ui-renderer";

import { m as mNow, useMessages } from "../../i18n/messages.ts";
import { openAppLink } from "../../navigation/rootNavigation.ts";
import { appAtomRegistry } from "../../state/registry.ts";
import { serverEnvironment, useEnvironmentScope } from "../../state/server.ts";
import { GroupedSection } from "../../ui/Grouped.tsx";
import { Pressable } from "../../ui/Pressable.tsx";
import { useTheme } from "../../ui/theme.ts";
import { showAlert } from "../../ui/uikit.ts";
import { addHomeWidgetToHomeScreen } from "../../widgets/addHomeWidget.ts";
import { isUnsupportedServer } from "../../widgets/homeWidgetsRuntime.ts";
import { Note, SettingsPage, TextBlock } from "./controls.tsx";
import { EllipsisMenu } from "./EllipsisMenu.tsx";
import { type SettingsTarget, settingsTargetsAtom } from "./EnvironmentPicker.tsx";

export function HomeWidgetsScreen() {
  const m = useMessages();
  const targets = useAtomValue(settingsTargetsAtom);
  return (
    <SettingsPage>
      <Note>
        {m(
          msg(
            "Ask an agent for a widget, such as “a widget with my open PRs”. Then add the base-layer widget to your Home Screen and pick it.",
          ),
        )}
      </Note>
      {targets.map((target) => (
        <EnvironmentWidgets key={target.environmentId} target={target} />
      ))}
    </SettingsPage>
  );
}

function widgetSummary(widget: HomeWidget): string {
  const label = (element: HomeWidget["elements"][number]): string => {
    switch (element.type) {
      case "text":
        return element.text;
      case "gauge":
      case "button":
        return element.label;
      case "counter":
        return `${element.label} ${element.value}`;
      case "list":
        return element.items.map((item) => item.text).join(", ");
      case "row":
        return element.items.map(label).join(" · ");
    }
  };
  return widget.elements.map(label).join(" · ");
}

function EnvironmentWidgets(props: { readonly target: SettingsTarget }) {
  const m = useMessages();
  const theme = useTheme();
  const environmentId = props.target.environmentId;
  const result = useAtomValue(serverEnvironment.homeWidgetsLive({ environmentId, input: {} }));
  const canOperate = useEnvironmentScope(environmentId, AuthOrchestrationOperateScope);
  const widgets = AsyncResult.getOrElse(result, () => null)?.widgets ?? [];
  const status =
    result._tag === "Failure"
      ? Cause.hasInterruptsOnly(result.cause)
        ? m(msg("The connection dropped before the widgets loaded."))
        : isUnsupportedServer(result.cause)
          ? m(msg("This environment's server does not support Home Screen widgets yet."))
          : (errorDisplayMessage(Cause.squash(result.cause), m) ?? m(msg("An error occurred.")))
      : result._tag === "Initial"
        ? m(msg("Loading widgets…"))
        : widgets.length === 0
          ? m(msg("No widgets yet."))
          : null;

  const openThread = (widget: HomeWidget) => {
    if (widget.threadId === undefined) return;
    openAppLink({ kind: "thread", environmentId, threadId: widget.threadId });
  };
  const remove = async (widget: HomeWidget) => {
    const choice = await showAlert(m(msg("Delete widget?")), widget.title, [
      { title: m(msg("Cancel")), style: "cancel" },
      { title: m(msg("Delete")), style: "destructive" },
    ]);
    if (choice !== 1) return;
    const outcome = await runAtomCommand(appAtomRegistry, serverEnvironment.deleteHomeWidget, {
      environmentId,
      input: { id: widget.id },
    });
    if (outcome._tag === "Failure" && !isAtomCommandInterrupted(outcome)) {
      void showAlert(m(msg("Could not delete widget")), atomCommandFailureMessage(outcome, mNow));
    }
  };

  return (
    <GroupedSection title={props.target.label}>
      {status === null ? null : (
        <TextBlock
          key="status"
          lines={[status]}
          {...(result._tag === "Failure" ? { tone: "danger" as const } : {})}
        />
      )}
      {widgets.map((widget) => (
        <View
          key={widget.id}
          layout={{
            flexDirection: "row",
            alignItems: "flex-start",
            gap: 4,
            paddingLeft: 18,
            paddingRight: 10,
            paddingTop: 12,
            paddingBottom: 12,
          }}
        >
          <Pressable onPress={() => openThread(widget)} layout={{ flex: 1, gap: 4 }}>
            <Text fontSize={17} color={theme.foreground} numberOfLines={1} iosRenderer="label">
              {widget.title}
            </Text>
            <Text fontSize={14} color={theme.secondary} numberOfLines={2}>
              {widgetSummary(widget)}
            </Text>
          </Pressable>
          <EllipsisMenu
            accessibilityTitle={m(msg`Actions for ${{ title: widget.title }}`)}
            items={[
              { id: "add", title: m(msg("Add to Home Screen")) },
              ...(widget.threadId === undefined
                ? []
                : [{ id: "thread", title: m(msg("Open thread")) }]),
              { id: "delete", title: m(msg("Delete")), destructive: true, disabled: !canOperate },
            ]}
            onSelect={(id) => {
              if (id === "add") addHomeWidgetToHomeScreen(m, environmentId, widget);
              else if (id === "thread") openThread(widget);
              else if (id === "delete") void remove(widget);
            }}
          />
        </View>
      ))}
    </GroupedSection>
  );
}
