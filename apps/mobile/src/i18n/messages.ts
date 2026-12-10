import { rebrandCustomerText } from "@t3tools/shared/riparianBrand";
import { getCurrentMessages, mFallback, type M } from "gt-react-native";

export type MessageResolver = M;

/**
 * Resolves a `msg()` message in the language on screen, at call time. For code outside React
 * (alerts, stores, notifications). Components use `useMessages()` so they re-render on a switch.
 * English when no I18nProvider is mounted, which is also all a unit test without one gets.
 */
export const m = ((message, values) => {
  const resolved = (getCurrentMessages() ?? mFallback)(message, values);
  return typeof resolved === "string" ? rebrandCustomerText(resolved) : resolved;
}) as M;
