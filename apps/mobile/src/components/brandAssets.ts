import Constants from "expo-constants";

const appVariant = Constants.expoConfig?.extra?.appVariant;

export const T3_CODE_BRAND_MARK_SOURCE =
  appVariant === "development"
    ? require("../../../../assets/dev/blueprint-web-apple-touch-180.png")
    : appVariant === "preview"
      ? require("../../../../assets/nightly/nightly-web-apple-touch-180.png")
      : require("../../../../assets/prod/t3-black-web-apple-touch-180.png");

/** The slop3 logo's crown and "S3", cut out of the app icon; replaces the "S3" wordmark. */
export const S3_CROWN_LOGO_SOURCE = require("../../assets/brand/s3-crown.png");
export const S3_CROWN_LOGO_ASPECT_RATIO = 93 / 72;
