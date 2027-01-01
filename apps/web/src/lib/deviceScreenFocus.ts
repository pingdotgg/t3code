export const DEVICE_SCREEN_ATTRIBUTE = "data-device-screen";

/** A focused device screen takes pastes itself; `doc` is the window to ask about. */
export function isDeviceScreenFocused(doc: Document = document): boolean {
  return doc.activeElement?.hasAttribute(DEVICE_SCREEN_ATTRIBUTE) ?? false;
}
