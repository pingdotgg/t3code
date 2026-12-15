import type { EnvironmentId, HomeWidget } from "@t3tools/contracts";
import { msg } from "gt-i18n";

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
  void showAlert(
    m(msg("Add to Home Screen")),
    m(
      msg`Touch and hold an empty spot on your Home Screen, tap Edit, then Add Widget. Search for T3 Code and add Custom Widget. Then touch and hold it, tap Edit Widget, and choose “${{ title: widget.title }}”.`,
    ),
    [{ title: m(msg("OK")), style: "cancel" }],
  );
}
