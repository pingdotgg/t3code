import { SecureTextFieldView } from "app-t3uikit";
import { msg } from "gt-i18n";
import { useCallback, useLayoutEffect, useRef, useState } from "react";
import { registerView, type SharedViewProps, View, viewPropsSetters } from "nitro-ui-renderer";

import { useMessages } from "../i18n/messages.ts";
import { Icon } from "./Icon.tsx";
import { Pressable } from "./Pressable.tsx";
import { useTheme } from "./theme.ts";

interface NativeProps extends SharedViewProps {
  placeholder?: string;
  textColor?: string;
  placeholderColor?: string;
  fontSize?: number;
  revealed?: boolean;
  editable?: boolean;
  credential?: string;
}

declare module "nitro-ui-renderer" {
  interface ViewDefinitionMap {
    SecureTextFieldView: { view: SecureTextFieldView; props: NativeProps };
  }
}

const NativeSecureTextField = registerView("SecureTextFieldView", () => new SecureTextFieldView(), {
  ...viewPropsSetters,
  placeholder: (view, value) => {
    view.placeholder = value ?? "";
  },
  textColor: (view, value) => {
    view.textColor = value ?? "";
  },
  placeholderColor: (view, value) => {
    view.placeholderColor = value ?? "";
  },
  fontSize: (view, value) => {
    view.fontSize = value ?? 17;
  },
  revealed: (view, value) => {
    view.revealed = value ?? false;
  },
  editable: (view, value) => {
    view.editable = value ?? true;
  },
  credential: (view, value) => {
    view.credential = value ?? "";
  },
});

const FIELD_HEIGHT = 44;

/**
 * apps/mobile's SecretTextInput: a masked line with an eye toggle. The text lives in the native
 * field; `onChangeText` reports it, and `onMount` hands over the view to clear or focus it.
 */
export function SecureTextField(props: {
  readonly placeholder: string;
  readonly editable?: boolean;
  /** For a sign-in form: the system may fill the field and save it. A username is never masked. */
  readonly credential?: "username" | "password";
  readonly onChangeText: (text: string) => void;
  readonly onSubmit?: (text: string) => void;
  readonly onMount?: (view: SecureTextFieldView | null) => void;
}) {
  const theme = useTheme();
  const m = useMessages();
  const [revealed, setRevealed] = useState(false);
  const username = props.credential === "username";
  const latest = useRef(props);
  useLayoutEffect(() => {
    latest.current = props;
  });
  const ref = useCallback((view: SecureTextFieldView | null) => {
    if (view === null) return;
    view.setOnChange((text) => latest.current.onChangeText(text));
    view.setOnSubmit((text) => latest.current.onSubmit?.(text));
    latest.current.onMount?.(view);
    return () => {
      view.setOnChange(undefined);
      view.setOnSubmit(undefined);
      latest.current.onMount?.(null);
    };
  }, []);

  return (
    <View layout={{ flexDirection: "row", alignItems: "center", gap: 8, height: FIELD_HEIGHT }}>
      <NativeSecureTextField
        ref={ref}
        placeholder={props.placeholder}
        textColor={theme.foreground}
        placeholderColor={theme.tertiary}
        fontSize={17}
        revealed={revealed || username}
        credential={props.credential ?? ""}
        editable={props.editable ?? true}
        layout={{ flex: 1, height: FIELD_HEIGHT }}
      />
      {username ? null : (
        <Pressable
          onPress={() => setRevealed((shown) => !shown)}
          accessibilityTitle={revealed ? m(msg("Hide secret")) : m(msg("Show secret"))}
          layout={{
            width: 32,
            height: FIELD_HEIGHT,
            justifyContent: "center",
            alignItems: "center",
          }}
        >
          <Icon name={revealed ? "eye.slash" : "eye"} size={17} color={theme.muted} />
        </Pressable>
      )}
    </View>
  );
}
