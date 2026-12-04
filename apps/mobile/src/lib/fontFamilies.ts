import { Platform } from "react-native";

export const FONT_FAMILIES = {
  regular: "DMSans-Regular",
  medium: "DMSans-Medium",
  bold: "DMSans-Bold",
} as const;

export const SYSTEM_FONT_FAMILY = Platform.OS === "ios" ? "System" : "sans-serif";
