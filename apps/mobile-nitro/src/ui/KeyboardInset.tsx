import { KeyboardInsetView } from "app-t3uikit";
import { registerView, type SharedViewProps, viewPropsSetters } from "nitro-ui-renderer";

declare module "nitro-ui-renderer" {
  interface ViewDefinitionMap {
    KeyboardInsetView: {
      view: KeyboardInsetView;
      props: SharedViewProps & {
        anchorsToEnd?: boolean;
        contentRise?: number;
        contentRoomNeeded?: number;
        onContentRoomShort?: (short: boolean, editorRoom: number) => void;
      };
    };
  }
}

/**
 * Keeps a screen clear of the keyboard natively: its last child rides the keyboard and the first
 * scroll view inside it gains the overlap as inset. Children lay out for the keyboard-hidden state.
 */
export const KeyboardInset = registerView("KeyboardInsetView", () => new KeyboardInsetView(), {
  ...viewPropsSetters,
  anchorsToEnd: (view, value) => {
    view.anchorsToEnd = value ?? false;
  },
  contentRise: (view, value) => {
    view.contentRise = value ?? 0;
  },
  contentRoomNeeded: (view, value) => {
    view.contentRoomNeeded = value ?? 0;
  },
  onContentRoomShort: (view, value) => {
    view.setOnContentRoomShort(value);
  },
});
