import type { AuthEnvironmentScope } from "@t3tools/contracts/auth";
import { AUTH_SCOPE_OPTIONS } from "@t3tools/shared/authScopeOptions";
import { T, useGT, useMessages } from "gt-react-native";
import { type ReactNode, useState } from "react";
import { View } from "react-native";

import { type AppSymbolName, SymbolView } from "../../../components/ui/AppSymbol";
import { AppText as Text } from "../../../components/ui/AppText";
import { ListActionRow } from "../../../components/ui/ListActionRow";
import { ListRowLayout } from "../../../components/ui/ListRowLayout";
import { RowPressable } from "../../../components/ui/RowPressable";

/** A pairing link or client that opens to what it was granted and the action that ends it. */
export function AccessRow(props: {
  readonly icon: AppSymbolName;
  readonly label: string;
  readonly badge?: string;
  readonly description: string;
  readonly status: string;
  readonly scopes: ReadonlyArray<AuthEnvironmentScope>;
  readonly onOpenChange?: (open: boolean) => void;
  /** Takes the place of `revoke` once there is nothing left to revoke. */
  readonly ended?: string;
  readonly revoke?: {
    readonly busy: boolean;
    readonly disabled: boolean;
    readonly onPress: () => void;
  };
}) {
  const gt = useGT();
  const messages = useMessages();
  const [open, setOpen] = useState(false);
  let action: ReactNode = null;
  if (props.ended !== undefined) {
    action = <ListRowLayout icon="info.circle" label={props.ended} disabled />;
  } else if (props.revoke) {
    action = (
      <ListActionRow
        icon="xmark.circle"
        tone="danger"
        label={props.revoke.busy ? gt`Revoking…` : gt`Revoke`}
        loading={props.revoke.busy}
        disabled={props.revoke.disabled}
        onPress={props.revoke.onPress}
      />
    );
  }
  return (
    <View>
      <RowPressable
        accessibilityRole="button"
        accessibilityLabel={[props.label, props.badge, props.description]
          .filter(Boolean)
          .join(", ")}
        accessibilityState={{ expanded: open }}
        onPress={() => {
          setOpen(!open);
          props.onOpenChange?.(!open);
        }}
        className="bg-grouped-card"
      >
        <ListRowLayout
          icon={props.icon}
          label={props.label}
          description={props.description}
          detail={props.badge}
          accessory={
            <SymbolView
              name={open ? "chevron.up" : "chevron.down"}
              size={14}
              tintColorClassName="accent-chevron"
              type="monochrome"
              weight="semibold"
            />
          }
        />
      </RowPressable>
      {open ? (
        <>
          <View className="gap-1 px-4 pb-3">
            <Text textRole="footnote" className="text-foreground-muted">
              {props.status}
            </Text>
            <Text textRole="footnote" className="pt-2 font-t3-medium text-foreground">
              <T>Granted scopes</T>
            </Text>
            {props.scopes.map((scope) => {
              const title = AUTH_SCOPE_OPTIONS.find((option) => option.scope === scope)?.title;
              return (
                <Text key={scope} textRole="footnote" className="text-foreground-muted">
                  {title === undefined ? scope : messages(title)}
                </Text>
              );
            })}
          </View>
          {action}
        </>
      ) : null}
    </View>
  );
}
