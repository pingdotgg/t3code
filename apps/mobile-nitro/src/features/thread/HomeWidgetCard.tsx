import { useAtomValue } from "@effect/atom-react";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { HomeWidget } from "@t3tools/contracts/homeWidget";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { msg } from "gt-i18n";
import { Text, View } from "nitro-ui-renderer";

import { useMessages } from "../../i18n/messages.ts";
import { serverEnvironment } from "../../state/server.ts";
import { Button } from "../../ui/Button.tsx";
import { Icon } from "../../ui/Icon.tsx";
import { type Theme, useTheme } from "../../ui/theme.ts";
import { addHomeWidgetToHomeScreen } from "../../widgets/addHomeWidget.ts";

const MAX_PREVIEW_ELEMENTS = 5;

/** A widget an agent saved with `t3_widget_set`, shown as it is now, with a way to place it. */
export function HomeWidgetCard(props: {
  readonly environmentId: EnvironmentId;
  readonly widgetId: string;
}) {
  const m = useMessages();
  const theme = useTheme();
  const result = useAtomValue(
    serverEnvironment.homeWidgetsLive({ environmentId: props.environmentId, input: {} }),
  );
  const widgets = AsyncResult.getOrElse(result, () => null)?.widgets;
  const widget = widgets?.find((candidate) => candidate.id === props.widgetId);
  return (
    <View layout={{ paddingLeft: 16, paddingRight: 16, paddingTop: 4, paddingBottom: 8 }}>
      <View
        layout={{ gap: 10, padding: 14, borderWidth: 1 }}
        style={{ background: theme.cardAlt, borderColor: theme.border, cornerRadius: 16 }}
      >
        <View layout={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
          <Icon name="square.grid.2x2" size={14} color={theme.secondary} />
          <Text fontSize={12} color={theme.secondary}>
            {m(msg("Home Screen widget"))}
          </Text>
        </View>
        {widget === undefined ? (
          <Text fontSize={14} color={theme.secondary}>
            {result._tag === "Failure"
              ? m(msg("This widget couldn't load. Check that its environment is connected."))
              : widgets === undefined || widgets === null
                ? m(msg("Loading widget…"))
                : m(msg("This widget was deleted."))}
          </Text>
        ) : (
          <>
            <WidgetPreview widget={widget} theme={theme} />
            <Button
              label={m(msg("Add to Home Screen"))}
              icon="plus"
              tone="primary"
              compact
              onPress={() => addHomeWidgetToHomeScreen(m, props.environmentId, widget)}
            />
          </>
        )}
      </View>
    </View>
  );
}

function WidgetPreview(props: { readonly widget: HomeWidget; readonly theme: Theme }) {
  const { widget, theme } = props;
  return (
    <View layout={{ gap: 6 }}>
      <Text fontSize={16} color={theme.foreground} numberOfLines={1} iosRenderer="label">
        {widget.title}
      </Text>
      {widget.elements.slice(0, MAX_PREVIEW_ELEMENTS).map((element, index) => (
        // oxlint-disable-next-line react/no-array-index-key -- elements have no ids, and their position is what the widget addresses
        <PreviewElement key={index} element={element} theme={theme} />
      ))}
    </View>
  );
}

function PreviewElement(props: {
  readonly element: HomeWidget["elements"][number];
  readonly theme: Theme;
}) {
  const { element, theme } = props;
  switch (element.type) {
    case "text":
      return (
        <Text
          fontSize={
            element.style === "metric"
              ? 22
              : element.style === "title"
                ? 16
                : element.style === "caption"
                  ? 12
                  : 14
          }
          color={element.style === "caption" ? theme.secondary : theme.foreground}
          numberOfLines={2}
        >
          {element.text}
        </Text>
      );
    case "gauge":
      return (
        <View layout={{ gap: 4 }}>
          <Text fontSize={13} color={theme.secondary} numberOfLines={1}>
            {element.label}
          </Text>
          <View layout={{ height: 6 }} style={{ background: theme.subtleStrong, cornerRadius: 3 }}>
            <View
              layout={{ height: 6, width: `${Math.round(element.value * 100)}%` }}
              style={{ background: theme.primary, cornerRadius: 3 }}
            />
          </View>
        </View>
      );
    case "list":
      return (
        <View layout={{ gap: 2 }}>
          {element.items.slice(0, 4).map((item, index) => (
            <View
              // oxlint-disable-next-line react/no-array-index-key -- list items have no ids
              key={index}
              layout={{ flexDirection: "row", alignItems: "center", gap: 6 }}
            >
              {item.done === undefined ? (
                <Text fontSize={14} color={theme.foreground}>
                  •
                </Text>
              ) : (
                <Icon
                  name={item.done ? "checkmark.square" : "square"}
                  size={14}
                  color={item.done ? theme.secondary : theme.foreground}
                />
              )}
              <Text
                fontSize={14}
                color={item.done === true ? theme.secondary : theme.foreground}
                numberOfLines={1}
                layout={{ flexShrink: 1 }}
              >
                {item.text}
              </Text>
            </View>
          ))}
        </View>
      );
    case "counter":
      return (
        <Text fontSize={14} color={theme.foreground} numberOfLines={1}>
          {`${element.label}  ${element.value}`}
        </Text>
      );
    case "button":
      return (
        <Text fontSize={14} color={theme.primaryText} numberOfLines={1}>
          {element.label}
        </Text>
      );
    case "row":
      return (
        <View layout={{ flexDirection: "row", gap: 12 }}>
          {element.items.map((item, index) => (
            // oxlint-disable-next-line react/no-array-index-key -- elements have no ids, and their position is what the widget addresses
            <View key={index} layout={{ flex: 1 }}>
              <PreviewElement element={item} theme={theme} />
            </View>
          ))}
        </View>
      );
  }
}
