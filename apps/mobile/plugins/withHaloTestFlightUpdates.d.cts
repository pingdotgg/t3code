import type { ConfigPlugin } from "expo/config-plugins";

declare const withHaloTestFlightUpdates: ConfigPlugin & {
  configureTestFlightUpdatesPodfile(contents: string): string;
};
export = withHaloTestFlightUpdates;
