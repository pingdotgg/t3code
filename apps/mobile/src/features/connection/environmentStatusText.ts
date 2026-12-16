import {
  connectionErrorText,
  connectionStatusText,
  type EnvironmentConnectionPresentation,
} from "@t3tools/client-runtime/connection";
import type { UiTranslator } from "@t3tools/shared/uiLocale";
import type { MarkedText } from "@t3tools/client-runtime/errors";

import type { MessageResolver } from "../../i18n/messages";
import { mSource } from "gt-react-native";

/** Connection error text from runtime state, in the current language when the error is marked. */
export function runtimeConnectionErrorText(
  state: { readonly connectionError: string | null; readonly i18nConnectionError?: MarkedText },
  resolve: MessageResolver = mSource,
): string | null {
  return connectionErrorText(
    {
      error: state.connectionError,
      ...(state.i18nConnectionError === undefined ? {} : { i18nError: state.i18nConnectionError }),
    },
    resolve,
  );
}

export function environmentStatusText(
  connection: EnvironmentConnectionPresentation,
  t: UiTranslator,
  resolve: MessageResolver = mSource,
): string {
  const error = connectionErrorText(connection, resolve);
  return connection.phase === "unsupported" && error !== null
    ? connection.i18nError === undefined
      ? t(error)
      : error
    : connectionStatusText(connection, t, resolve);
}
