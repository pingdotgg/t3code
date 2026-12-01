import { useGT } from "gt-react-native";
import { Pressable } from "react-native";

import type { useMediaActions } from "../state/mediaActions";
import { AppActivityIndicator } from "./ui/AppActivityIndicator";
import { SymbolView } from "./ui/AppSymbol";

/** The visible way to save a video: the media menu only opens on a long press. */
export function MediaDownloadButton(props: {
  readonly download: NonNullable<ReturnType<typeof useMediaActions>["download"]>;
  readonly name: string;
}) {
  const gt = useGT();
  const { download } = props;
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={gt("Download {name}", { name: props.name })}
      accessibilityState={{ disabled: download.disabled, busy: download.busy }}
      disabled={download.disabled}
      onPress={download.run}
      hitSlop={4}
      className="absolute top-1 right-1 size-11 items-center justify-center rounded-full bg-black/60"
    >
      {download.busy ? (
        <AppActivityIndicator color="#ffffff" accessibilityLabel={gt("Saving video…")} />
      ) : (
        <SymbolView
          name={download.saved ? "checkmark" : "tray.and.arrow.down"}
          size={20}
          tintColor="#ffffff"
          type="monochrome"
        />
      )}
    </Pressable>
  );
}
