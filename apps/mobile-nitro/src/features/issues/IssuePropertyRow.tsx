import {
  formatIssuePropertyScalar,
  isEmptyIssuePropertyValue,
  isIssuePropertyObject,
  issuePropertyObjectLabel,
} from "@t3tools/client-runtime/issue-properties";
import type { IssueProperty } from "@t3tools/contracts";
import { msg } from "gt-i18n";
import { useState } from "react";
import { Text, View } from "nitro-ui-renderer";

import { useMessages } from "../../i18n/messages.ts";
import { Icon } from "../../ui/Icon.tsx";
import { Pressable } from "../../ui/Pressable.tsx";
import { useTheme } from "../../ui/theme.ts";

function PropertyValue({ value }: { readonly value: IssueProperty["value"] }) {
  const m = useMessages();
  const theme = useTheme();
  const [expanded, setExpanded] = useState(false);
  if (value === null || isEmptyIssuePropertyValue(value)) {
    return (
      <Text fontSize={14} color={theme.secondary}>
        {m(msg({ context: "an issue field with no value" })`None`)}
      </Text>
    );
  }
  if (typeof value !== "object") {
    const text =
      typeof value === "boolean"
        ? m(value ? msg("Yes") : msg("No"))
        : formatIssuePropertyScalar(value);
    return (
      <Text fontSize={14} color={theme.foreground} numberOfLines={0}>
        {text}
      </Text>
    );
  }
  if (!isIssuePropertyObject(value)) {
    return (
      <View layout={{ gap: 4 }}>
        {value.map((entry, index) => (
          // oxlint-disable-next-line react/no-array-index-key -- tracker array values have no IDs.
          <PropertyValue key={`${index}:${JSON.stringify(entry)}`} value={entry} />
        ))}
      </View>
    );
  }
  const name = issuePropertyObjectLabel(value);
  if (name !== null) {
    return (
      <Text fontSize={14} color={theme.foreground} numberOfLines={0}>
        {name}
      </Text>
    );
  }
  return (
    <View layout={{ gap: 6 }}>
      <Pressable onPress={() => setExpanded(!expanded)}>
        <Text fontSize={14} color={theme.primary}>
          {m(expanded ? msg("Hide value") : msg("View value"))}
        </Text>
      </Pressable>
      {expanded
        ? Object.entries(value).map(([key, entry]) => (
            <View key={key} layout={{ gap: 2, paddingLeft: 10 }}>
              <Text fontSize={12} color={theme.secondary}>
                {key}
              </Text>
              <PropertyValue value={entry} />
            </View>
          ))
        : null}
    </View>
  );
}

export function IssuePropertyRow(props: {
  readonly property: IssueProperty;
  readonly pinned: boolean;
  readonly disabled: boolean;
  readonly onToggle: (id: string) => void;
}) {
  const m = useMessages();
  const theme = useTheme();
  const { property, pinned, disabled } = props;
  return (
    <View layout={{ flexDirection: "row", alignItems: "center", gap: 10, minHeight: 40 }}>
      <View layout={{ flex: 1 }}>
        <Text fontSize={13} color={theme.secondary} numberOfLines={0}>
          {property.label}
        </Text>
      </View>
      <View layout={{ flex: 2 }}>
        <PropertyValue value={property.value} />
      </View>
      <Pressable
        isUserInteractionEnabled={!disabled}
        onPress={() => {
          if (!disabled) props.onToggle(property.id);
        }}
        layout={{
          width: 44,
          minHeight: 40,
          justifyContent: "center",
          alignItems: "center",
          gap: 2,
        }}
      >
        <Icon
          name={pinned ? "pin.slash" : "pin"}
          size={15}
          color={disabled ? theme.tertiary : theme.secondary}
        />
        <Text fontSize={10} color={disabled ? theme.tertiary : theme.secondary}>
          {m(pinned ? msg("Unpin") : msg("Pin"))}
        </Text>
      </Pressable>
    </View>
  );
}
