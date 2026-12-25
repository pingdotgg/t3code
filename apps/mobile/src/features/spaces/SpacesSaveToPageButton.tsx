import { useAtomValue } from "@effect/atom-react";
import * as Haptics from "expo-haptics";
import { useGT } from "gt-react-native";
import type { EnvironmentId } from "@t2code/contracts/baseSchemas";
import { useState } from "react";
import { Platform, Pressable, type ColorValue } from "react-native";

import { SymbolView } from "../../components/ui/AppSymbol";
import { environmentPresentations } from "../../state/presentation";
import { spacesEnvironment } from "../../state/spaces";
import { SpacesSaveToPageSheet } from "./SpacesSaveToPageSheet";
import { saveToPageAvailable } from "./saveToPage";

/** The assistant message action that saves its text to a page; absent where Spaces cannot take it. */
export function SpacesSaveToPageButton(props: {
  readonly environmentId: EnvironmentId;
  readonly markdown: string;
  readonly iconColor: ColorValue;
  readonly buttonSize: number;
  readonly iconSize: number;
}) {
  const gt = useGT();
  const { environmentId } = props;
  const capability = useAtomValue(environmentPresentations.presentationAtom(environmentId))
    ?.serverConfig?.environment.capabilities.spaces;
  const allowed = useAtomValue(spacesEnvironment.createPage.permissionAtom(environmentId));
  const [open, setOpen] = useState(false);
  if (!saveToPageAvailable(capability) || !allowed || props.markdown.trim().length === 0)
    return null;
  return (
    <>
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={gt`Save to page`}
        onPress={() => {
          void Haptics.selectionAsync();
          setOpen(true);
        }}
        className="h-7 w-7 items-center justify-center"
        style={
          Platform.OS === "android"
            ? { width: props.buttonSize, height: props.buttonSize }
            : undefined
        }
      >
        <SymbolView
          name="doc.text"
          size={props.iconSize}
          tintColor={props.iconColor}
          type="monochrome"
        />
      </Pressable>
      {open ? (
        <SpacesSaveToPageSheet
          environmentId={environmentId}
          markdown={props.markdown}
          onClose={() => setOpen(false)}
        />
      ) : null}
    </>
  );
}
