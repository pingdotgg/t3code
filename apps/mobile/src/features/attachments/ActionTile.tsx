import { useGT } from "gt-react-native";
import { Pressable, StyleSheet, View } from "react-native";

import { SymbolView, type AppSymbolName } from "../../components/ui/AppSymbol";
import { AppText as Text } from "../../components/ui/AppText";

const SPLIT_GAP = 2;

function TileButton(props: {
  readonly testID: string;
  readonly label: string;
  readonly accessibilityLabel: string;
  readonly icon: AppSymbolName;
  readonly compact: boolean;
  readonly disabled: boolean;
  readonly onPress: () => void;
}) {
  return (
    <Pressable
      testID={props.testID}
      accessibilityRole="button"
      accessibilityLabel={props.accessibilityLabel}
      disabled={props.disabled}
      onPress={props.onPress}
      className="flex-1 items-center justify-center bg-secondary px-2 active:opacity-75 disabled:opacity-50"
      style={props.compact ? styles.compact : styles.full}
    >
      <SymbolView
        name={props.icon}
        size={props.compact ? 18 : 24}
        weight="medium"
        tintColorClassName="accent-foreground"
        type="monochrome"
      />
      <Text
        numberOfLines={1}
        maxFontSizeMultiplier={1.2}
        className="font-t3-medium text-xs text-foreground"
      >
        {props.label}
      </Text>
    </Pressable>
  );
}

/** Row 1 Cell 2: stacked Scan + Files when document scanning is available, or full-height Files. */
export function ActionTile(props: {
  readonly side: number;
  readonly canScan: boolean;
  readonly allowFiles: boolean;
  readonly disabled: boolean;
  readonly rounded?: boolean | undefined;
  readonly onScan: () => void;
  readonly onFiles: () => void;
}) {
  const gt = useGT();
  if (!props.canScan && !props.allowFiles) return null;
  const isSplit = props.canScan && props.allowFiles;
  return (
    <View
      testID="attachment-action-tile"
      style={[
        styles.container,
        { width: props.side, height: props.side },
        props.rounded && styles.rounded,
        isSplit && styles.split,
      ]}
    >
      {props.canScan ? (
        <TileButton
          testID="attachment-scan"
          label={gt({ context: "verb, scan a paper document with the camera" })`Scan`}
          accessibilityLabel={gt`Scan Document`}
          icon="doc.viewfinder"
          compact={isSplit}
          disabled={props.disabled}
          onPress={props.onScan}
        />
      ) : null}
      {props.allowFiles ? (
        <TileButton
          testID="attachment-files"
          label={gt({ context: "noun, button opening the files picker" })`Files`}
          accessibilityLabel={gt`Choose Files`}
          icon="folder"
          compact={isSplit}
          disabled={props.disabled}
          onPress={props.onFiles}
        />
      ) : null}
    </View>
  );
}

/** Row 1 Cell 3: calm square Secret tile matching the leading tile pattern when supported. */
export function SecretTile(props: {
  readonly side: number;
  readonly disabled: boolean;
  readonly rounded?: boolean | undefined;
  readonly onPress: () => void;
}) {
  const gt = useGT();
  return (
    <View
      style={[
        styles.container,
        { width: props.side, height: props.side },
        props.rounded && styles.rounded,
      ]}
    >
      <TileButton
        testID="attachment-secret"
        label={gt({ context: "noun, button opening the add secret sheet" })`Secret`}
        accessibilityLabel={gt`Add Secret`}
        icon="lock"
        compact={false}
        disabled={props.disabled}
        onPress={props.onPress}
      />
    </View>
  );
}

const styles = StyleSheet.create({
  container: { overflow: "hidden" },
  rounded: { borderRadius: 16 },
  split: { gap: SPLIT_GAP },
  compact: { gap: 3 },
  full: { gap: 8 },
});
