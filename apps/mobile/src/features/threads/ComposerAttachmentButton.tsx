import type { EnvironmentId, ServerProviderPlugin } from "@t3tools/contracts";
import { Image } from "expo-image";
import { T, useGT } from "gt-react-native";
import { type ComponentProps, useRef, useState } from "react";
import { Keyboard, Pressable, ScrollView, TextInput, View } from "react-native";

import { AppText as Text } from "../../components/ui/AppText";
import { SymbolView } from "../../components/ui/AppSymbol";
import { PaneSheet } from "../../components/ui/PaneSheet";
import { SheetHeader } from "../../components/ui/SheetHeader";
import { useAndroidControlSizing } from "../../components/ui/useAndroidControlSizing";
import { formSheetDetents } from "../../native/sheet-surface";
import { useComposerPathSearch } from "../../state/queries";

function AddRow(props: {
  readonly title: string;
  readonly description?: string | undefined;
  readonly symbol: ComponentProps<typeof SymbolView>["name"];
  readonly iconUrl?: string | undefined;
  readonly onPress: () => void;
}) {
  return (
    <Pressable
      accessibilityRole="button"
      className="min-h-11 flex-row items-center gap-3 rounded-xl px-3 py-2 active:bg-foreground/10"
      onPress={props.onPress}
    >
      {props.iconUrl ? (
        <Image source={props.iconUrl} style={{ width: 20, height: 20 }} contentFit="contain" />
      ) : (
        <SymbolView name={props.symbol} size={20} tintColorClassName="accent-icon" />
      )}
      <View className="min-w-0 flex-1">
        <Text className="text-sm text-foreground" numberOfLines={1}>
          {props.title}
        </Text>
        {props.description ? (
          <Text className="text-xs text-foreground-muted" numberOfLines={2}>
            {props.description}
          </Text>
        ) : null}
      </View>
    </Pressable>
  );
}

export function ComposerAttachmentButton(props: {
  readonly disabled?: boolean;
  readonly size?: "regular" | "large";
  readonly supportsFiles: boolean;
  readonly references?: {
    readonly environmentId: EnvironmentId;
    readonly cwd: string | null;
    readonly plugins: ReadonlyArray<ServerProviderPlugin>;
    readonly onFolder: (path: string) => void;
    readonly onPlugin: (plugin: ServerProviderPlugin) => void;
  };
  readonly onPickMedia: () => Promise<void>;
  readonly onPickFiles: () => Promise<void>;
}) {
  const gt = useGT();
  const { scale } = useAndroidControlSizing();
  const [phase, setPhase] = useState<"closed" | "open" | "closing">("closed");
  const [browsingFolders, setBrowsingFolders] = useState(false);
  const [query, setQuery] = useState("");
  const afterDismiss = useRef<(() => void) | null>(null);
  const folders = useComposerPathSearch({
    environmentId: props.references?.environmentId ?? null,
    cwd: browsingFolders && phase !== "closed" ? (props.references?.cwd ?? null) : null,
    query: browsingFolders ? query : null,
    kind: "directory",
  });
  const close = (action?: () => void) => {
    if (phase !== "open") return;
    afterDismiss.current = action ?? null;
    setPhase("closing");
  };
  const dismissed = () => {
    const action = afterDismiss.current;
    afterDismiss.current = null;
    setBrowsingFolders(false);
    setQuery("");
    setPhase("closed");
    action?.();
  };

  return (
    <>
      <Pressable
        accessibilityLabel={props.references ? gt("Add") : gt("Add attachment")}
        accessibilityRole="button"
        accessibilityState={{ disabled: props.disabled }}
        className="size-[44px] shrink-0 items-center justify-center rounded-full active:opacity-70 disabled:opacity-50"
        disabled={props.disabled}
        onPress={() => {
          Keyboard.dismiss();
          setPhase("open");
        }}
      >
        <SymbolView
          name="plus"
          size={Math.round((props.size === "large" ? 26 : 20) * scale)}
          weight="regular"
          tintColorClassName="accent-icon"
          type="monochrome"
        />
      </Pressable>
      {phase !== "closed" && (
        <PaneSheet
          isOpen={phase === "open"}
          detents={formSheetDetents(0.5, 0.9)}
          onDismiss={dismissed}
          onNativeDismiss={dismissed}
        >
          <SheetHeader
            presentation="inline"
            title={browsingFolders ? gt("Reference a folder") : gt("Add")}
            onClose={() => close()}
            actions={
              browsingFolders
                ? [
                    {
                      accessibilityLabel: gt("Back"),
                      icon: "chevron.left",
                      onPress: () => {
                        setQuery("");
                        setBrowsingFolders(false);
                      },
                    },
                  ]
                : []
            }
          />
          <ScrollView
            className="flex-1 px-3"
            contentContainerStyle={{ paddingBottom: 24 }}
            keyboardShouldPersistTaps="handled"
          >
            {browsingFolders ? (
              <>
                <TextInput
                  accessibilityLabel={gt("Search workspace folders")}
                  placeholder={gt("Search workspace folders")}
                  className="mx-2 my-2 rounded-lg bg-grouped-card px-3 py-2 text-foreground"
                  value={query}
                  onChangeText={setQuery}
                />
                {folders.isPending || folders.error || folders.entries.length === 0 ? (
                  <Text
                    accessibilityLiveRegion="polite"
                    className="px-3 py-2 text-sm text-foreground-muted"
                  >
                    {folders.error ??
                      (folders.isPending ? gt("Searching…") : gt("No folders found"))}
                  </Text>
                ) : (
                  folders.entries.map(({ path }) => (
                    <AddRow
                      key={path}
                      title={path}
                      symbol="folder"
                      onPress={() => close(() => props.references?.onFolder(path))}
                    />
                  ))
                )}
              </>
            ) : (
              <>
                <Text className="px-3 pb-1 text-xs text-foreground-muted">
                  <T>Files and folders</T>
                </Text>
                <AddRow
                  title={gt("Photo Library")}
                  symbol="photo"
                  onPress={() => close(() => void props.onPickMedia())}
                />
                {props.supportsFiles && (
                  <AddRow
                    title={gt("Choose Files")}
                    symbol="folder"
                    onPress={() => close(() => void props.onPickFiles())}
                  />
                )}
                {props.references?.cwd && (
                  <AddRow
                    title={gt("Reference a folder")}
                    symbol="folder"
                    onPress={() => setBrowsingFolders(true)}
                  />
                )}
                {props.references && props.references.plugins.length > 0 && (
                  <>
                    <Text className="px-3 pt-3 pb-1 text-xs text-foreground-muted">
                      <T>Plugins</T>
                    </Text>
                    {props.references.plugins.map((plugin) => (
                      <AddRow
                        key={plugin.id}
                        title={plugin.displayName}
                        description={plugin.description}
                        symbol="square.grid.2x2"
                        iconUrl={plugin.iconUrl}
                        onPress={() => close(() => props.references?.onPlugin(plugin))}
                      />
                    ))}
                  </>
                )}
              </>
            )}
          </ScrollView>
        </PaneSheet>
      )}
    </>
  );
}
