import Constants from "expo-constants";

const appVariant = Constants.expoConfig?.extra?.appVariant;

export const D3_CODE_BRAND_MARK_SOURCE =
  appVariant === "development"
    ? require("../../../../assets/dev/blueprint-web-apple-touch-180.png")
    : require("../../../../assets/prod/d3-web-apple-touch-180.png");
