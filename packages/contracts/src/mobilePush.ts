import * as Schema from "effect/Schema";

import { TrimmedNonEmptyString } from "./baseSchemas.ts";

/** @public Registration payload for direct Expo push delivery. */
export const MobilePushRegistration = Schema.Struct({
  deviceId: TrimmedNonEmptyString,
  pushToken: TrimmedNonEmptyString,
});

/** @public */
export type MobilePushRegistration = typeof MobilePushRegistration.Type;
