import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { HomeWidget } from "@t3tools/contracts/homeWidget";
import { msg } from "gt-i18n";
import { Platform } from "nitro-ui-core";

import type { MessageResolver } from "../i18n/messages.ts";
import { t3Platform } from "../platform/native.ts";
import { showAlert } from "../ui/uikit.ts";
import { homeWidgetKey } from "./homeWidgets.ts";

/**
 * Places an agent-made widget on the Home Screen. Android asks the launcher to pin it already
 * showing this widget; iOS has no such API, so it explains the steps instead.
 */
export function addHomeWidgetToHomeScreen(
  m: MessageResolver,
  environmentId: EnvironmentId,
  widget: HomeWidget,
): void {
  if (t3Platform().requestPinHomeWidget(homeWidgetKey(environmentId, widget.id))) return;
  const title = widget.title;
  void showAlert(
    m(msg("Add to Home Screen")),
    Platform.OS === "android"
      ? m(
          msg`Touch and hold an empty spot on your Home Screen, tap Widgets, and add Custom Widget from base-layer. Then choose “${{ title }}”.`,
        )
      : m(
          msg`Touch and hold an empty spot on your Home Screen, tap Edit, then Add Widget. Search for base-layer and add Custom Widget. Then touch and hold it, tap Edit Widget, and choose “${{ title }}”.`,
        ),
    [{ title: m(msg("OK")), style: "cancel" }],
  );
}
