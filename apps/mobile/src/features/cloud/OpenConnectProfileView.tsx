import IconChevronLeft from "@tabler/icons-react-native/IconChevronLeft";
import IconLogout from "@tabler/icons-react-native/IconLogout";
import IconTrash from "@tabler/icons-react-native/IconTrash";
import IconUser from "@tabler/icons-react-native/IconUser";
import { useGT } from "gt-react-native";
import { useState } from "react";
import { ActivityIndicator, Pressable, ScrollView, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { AppText as Text } from "../../components/ui/AppText";
import * as Dialog from "../../components/ui/Dialog";
import { useCloudAuth, useCloudUser } from "./CloudAuthProvider";
import { useOpenConnectTheme } from "./openConnectTheme";
import { T3ConnectProfilePage } from "./T3ConnectProfilePage";

type ProfileTab = "account" | "openconnect";

export function OpenConnectProfileView(props: { readonly onHostBack: () => void }) {
  const gt = useGT();
  const insets = useSafeAreaInsets();
  const { colors, borderRadius } = useOpenConnectTheme();
  const { signOut, deleteAccount } = useCloudAuth();
  const { user } = useCloudUser();

  const [activeTab, setActiveTab] = useState<ProfileTab>("account");
  const [pendingAction, setPendingAction] = useState<"signout" | "delete" | null>(null);

  const handleSignOut = async () => {
    if (pendingAction !== null) return;
    setPendingAction("signout");
    await signOut().catch(() => undefined);
    setPendingAction(null);
  };

  const handleDeleteAccount = async () => {
    if (pendingAction !== null) return;
    setPendingAction("delete");
    try {
      await deleteAccount();
      setPendingAction(null);
    } catch (error) {
      setPendingAction(null);
      Dialog.alert(
        gt("Could not delete account"),
        error instanceof Error ? error.message : gt("Could not delete account."),
      );
    }
  };

  const confirmDeleteAccount = () => {
    Dialog.confirm({
      title: gt("Delete account?"),
      message: gt(
        "Your OpenConnect account and its linked relay environments will be permanently deleted.",
      ),
      confirmText: gt("Delete account"),
      destructive: true,
      onConfirm: () => {
        void handleDeleteAccount();
      },
    });
  };

  const displayName = user?.displayName ?? user?.email ?? gt("mncode Account");
  const secondaryLabel = user?.email ?? user?.accountId ?? "";

  return (
    <View collapsable={false} className="flex-1" style={{ backgroundColor: colors.background }}>
      <View
        className="gap-3 px-4 pb-3"
        style={{
          paddingTop: Math.max(insets.top, 12),
          borderBottomWidth: 1,
          borderBottomColor: colors.border,
        }}
      >
        <View className="flex-row items-center justify-between">
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={gt("Back")}
            hitSlop={10}
            onPress={props.onHostBack}
            className="size-10 items-center justify-center active:opacity-60"
          >
            <IconChevronLeft size={22} color={colors.foreground} />
          </Pressable>
          <Text className="text-base font-t3-semibold" style={{ color: colors.foreground }}>
            {activeTab === "account" ? gt("Account") : "OpenConnect"}
          </Text>
          <View className="size-10" />
        </View>

        <View
          className="flex-row p-1"
          style={{
            backgroundColor: colors.neutral,
            borderColor: colors.border,
            borderWidth: 1,
            borderRadius,
          }}
        >
          <TabSegmentButton
            label={gt("Account")}
            selected={activeTab === "account"}
            colors={colors}
            borderRadius={Math.max(borderRadius - 4, 12)}
            onPress={() => setActiveTab("account")}
          />
          <TabSegmentButton
            label="OpenConnect"
            selected={activeTab === "openconnect"}
            colors={colors}
            borderRadius={Math.max(borderRadius - 4, 12)}
            onPress={() => setActiveTab("openconnect")}
          />
        </View>
      </View>

      {activeTab === "openconnect" ? (
        <T3ConnectProfilePage />
      ) : (
        <ScrollView
          contentInsetAdjustmentBehavior="automatic"
          showsVerticalScrollIndicator={false}
          contentContainerStyle={{
            paddingHorizontal: 20,
            paddingTop: 20,
            paddingBottom: Math.max(insets.bottom, 20) + 20,
            gap: 16,
          }}
        >
          <View
            className="flex-row items-center gap-3.5 p-4"
            style={{
              backgroundColor: colors.neutral,
              borderColor: colors.border,
              borderWidth: 1,
              borderRadius,
            }}
          >
            <View
              className="size-11 items-center justify-center rounded-full"
              style={{
                backgroundColor: colors.input,
                borderColor: colors.border,
                borderWidth: 1,
              }}
            >
              <IconUser size={20} color={colors.foreground} />
            </View>
            <View className="min-w-0 flex-1 gap-0.5">
              <Text
                className="text-base font-t3-semibold"
                numberOfLines={1}
                style={{ color: colors.foreground }}
              >
                {displayName}
              </Text>
              {secondaryLabel ? (
                <Text
                  className="text-sm"
                  numberOfLines={1}
                  style={{ color: colors.mutedForeground }}
                >
                  {secondaryLabel}
                </Text>
              ) : null}
            </View>
          </View>

          <View className="gap-3">
            <Pressable
              accessibilityRole="button"
              accessibilityState={{
                disabled: pendingAction !== null,
                busy: pendingAction === "signout",
              }}
              disabled={pendingAction !== null}
              onPress={() => void handleSignOut()}
              className="min-h-12 flex-row items-center justify-center gap-2 px-4 active:opacity-80 disabled:opacity-60"
              style={{
                backgroundColor: colors.input,
                borderColor: colors.border,
                borderWidth: 1,
                borderRadius,
              }}
            >
              {pendingAction === "signout" ? (
                <ActivityIndicator color={colors.foreground} size="small" />
              ) : (
                <IconLogout size={18} color={colors.foreground} />
              )}
              <Text className="text-base font-t3-medium" style={{ color: colors.foreground }}>
                {gt("Sign out")}
              </Text>
            </Pressable>

            <Pressable
              accessibilityRole="button"
              accessibilityState={{
                disabled: pendingAction !== null,
                busy: pendingAction === "delete",
              }}
              disabled={pendingAction !== null}
              onPress={confirmDeleteAccount}
              className="min-h-12 flex-row items-center justify-center gap-2 px-4 active:opacity-80 disabled:opacity-60"
              style={{
                backgroundColor: colors.input,
                borderColor: colors.border,
                borderWidth: 1,
                borderRadius,
              }}
            >
              {pendingAction === "delete" ? (
                <ActivityIndicator color={colors.danger} size="small" />
              ) : (
                <IconTrash size={18} color={colors.danger} />
              )}
              <Text className="text-base font-t3-medium" style={{ color: colors.danger }}>
                {gt("Delete account")}
              </Text>
            </Pressable>
          </View>
        </ScrollView>
      )}
    </View>
  );
}

function TabSegmentButton(props: {
  readonly label: string;
  readonly selected: boolean;
  readonly colors: ReturnType<typeof useOpenConnectTheme>["colors"];
  readonly borderRadius: number;
  readonly onPress: () => void;
}) {
  return (
    <Pressable
      accessibilityRole="tab"
      accessibilityState={{ selected: props.selected }}
      onPress={props.onPress}
      className="min-h-9 flex-1 items-center justify-center px-3 active:opacity-80"
      style={{
        backgroundColor: props.selected ? props.colors.input : "transparent",
        borderRadius: props.borderRadius,
        borderWidth: props.selected ? 1 : 0,
        borderColor: props.selected ? props.colors.border : "transparent",
      }}
    >
      <Text
        className="text-sm font-t3-medium"
        style={{
          color: props.selected ? props.colors.foreground : props.colors.mutedForeground,
        }}
      >
        {props.label}
      </Text>
    </Pressable>
  );
}
