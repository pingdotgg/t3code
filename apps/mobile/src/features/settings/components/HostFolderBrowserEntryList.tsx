import { appendBrowsePathSegment } from "@t3tools/client-runtime/state/projects";
import { T, useGT } from "gt-react-native";
import { Pressable, View } from "react-native";

import { AppActivityIndicator } from "../../../components/ui/AppActivityIndicator";
import { SymbolView } from "../../../components/ui/AppSymbol";
import { AppText as Text } from "../../../components/ui/AppText";
import { Notice } from "../../../components/ui/Notice";
import { SettingsSection } from "./SettingsSection";

export interface MobileFolderEntryListView {
  readonly canReadFiles: boolean;
  readonly accessPending: boolean;
  readonly accessError: string | null;
  readonly queryPending: boolean;
  readonly queryError: string | null;
  readonly pathMissing: boolean;
  readonly canBrowseUp: boolean;
  readonly parentPath: string | null;
  readonly directoryPath: string;
  readonly entries: ReadonlyArray<{ readonly name: string; readonly fullPath: string }>;
}

export function MobileFolderEntryList(props: {
  readonly view: MobileFolderEntryListView;
  readonly onNavigate: (nextPath: string) => void;
}) {
  const gt = useGT();
  const { view } = props;
  if (!view.canReadFiles && !view.accessPending) {
    return (
      <Notice
        tone="danger"
        icon="exclamationmark.triangle"
        message={view.accessError ?? gt("This connection lacks permission to browse host folders.")}
      />
    );
  }
  if (view.pathMissing) {
    return (
      <Text className="px-2 text-sm text-foreground-muted">
        <T>This folder does not exist yet. It will be created when needed.</T>
      </Text>
    );
  }
  if (view.queryError !== null) {
    return <Notice tone="danger" icon="exclamationmark.triangle" message={view.queryError} />;
  }
  return (
    <SettingsSection title={gt("Browse folders")}>
      {view.accessPending || (view.queryPending && view.entries.length === 0) ? (
        <View className="items-center py-5">
          <AppActivityIndicator colorClassName="accent-icon-muted" />
        </View>
      ) : (
        <MobileFolderEntryRows {...view} onNavigate={props.onNavigate} />
      )}
    </SettingsSection>
  );
}

function MobileFolderEntryRows(props: {
  readonly canBrowseUp: boolean;
  readonly parentPath: string | null;
  readonly directoryPath: string;
  readonly entries: ReadonlyArray<{ readonly name: string; readonly fullPath: string }>;
  readonly onNavigate: (nextPath: string) => void;
}) {
  const gt = useGT();
  return (
    <>
      {props.canBrowseUp && props.parentPath !== null ? (
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={gt("Parent folder")}
          onPress={() => props.onNavigate(props.parentPath!)}
          className="min-h-12 flex-row items-center gap-3 px-4 py-2.5 active:opacity-60"
        >
          <SymbolView name="arrow.turn.left.up" size={18} tintColorClassName="accent-icon-muted" />
          <Text className="flex-1 text-base text-foreground">..</Text>
        </Pressable>
      ) : null}
      {props.entries.length === 0 && !props.canBrowseUp ? (
        <Text className="px-4 py-3 text-sm text-foreground-muted">
          <T>No subfolders found.</T>
        </Text>
      ) : null}
      {props.entries.map((entry, index) => (
        <Pressable
          key={entry.fullPath}
          accessibilityRole="button"
          accessibilityLabel={entry.name}
          onPress={() => props.onNavigate(appendBrowsePathSegment(props.directoryPath, entry.name))}
          className={
            index > 0 || props.canBrowseUp
              ? "min-h-12 flex-row items-center gap-3 border-t border-border-subtle px-4 py-2.5 active:opacity-60"
              : "min-h-12 flex-row items-center gap-3 px-4 py-2.5 active:opacity-60"
          }
        >
          <SymbolView name="folder" size={18} tintColorClassName="accent-icon-muted" />
          <Text className="flex-1 text-base text-foreground" numberOfLines={1}>
            {entry.name}
          </Text>
        </Pressable>
      ))}
    </>
  );
}
