import { msg } from "gt-react-native";

export const PROVIDER_ACCENT_COLORS: ReadonlyArray<{
  readonly color: string;
  readonly label: string;
}> = [
  { color: "#6b7280", label: msg("Gray", { $context: "colour name, project icon colour" }) },
  { color: "#ef4444", label: msg("Red", { $context: "colour name, project icon colour" }) },
  { color: "#f97316", label: msg("Orange", { $context: "colour name, project icon colour" }) },
  { color: "#f59e0b", label: msg("Amber", { $context: "colour name, project icon colour" }) },
  { color: "#eab308", label: msg("Yellow", { $context: "colour name, project icon colour" }) },
  { color: "#84cc16", label: msg("Lime", { $context: "colour name, project icon colour" }) },
  { color: "#22c55e", label: msg("Green", { $context: "colour name, project icon colour" }) },
  { color: "#10b981", label: msg("Emerald", { $context: "colour name, project icon colour" }) },
  { color: "#14b8a6", label: msg("Teal", { $context: "colour name, project icon colour" }) },
  { color: "#06b6d4", label: msg("Cyan", { $context: "colour name, project icon colour" }) },
  { color: "#0ea5e9", label: msg("Sky", { $context: "colour name, project icon colour" }) },
  { color: "#3b82f6", label: msg("Blue", { $context: "colour name, project icon colour" }) },
  { color: "#6366f1", label: msg("Indigo", { $context: "colour name, project icon colour" }) },
  { color: "#8b5cf6", label: msg("Violet", { $context: "colour name, project icon colour" }) },
  { color: "#a855f7", label: msg("Purple", { $context: "colour name, project icon colour" }) },
  { color: "#d946ef", label: msg("Fuchsia", { $context: "colour name, project icon colour" }) },
  { color: "#ec4899", label: msg("Pink", { $context: "colour name, project icon colour" }) },
  { color: "#f43f5e", label: msg("Rose", { $context: "colour name, project icon colour" }) },
];
