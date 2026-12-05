import * as Schema from "effect/Schema";

import { TrimmedNonEmptyString } from "./baseSchemas.ts";

const MobilePushDeviceId = TrimmedNonEmptyString.check(Schema.isMaxLength(128));

/** @public Registration payload for direct Expo push delivery. */
export const MobilePushRegistration = Schema.Struct({
  deviceId: MobilePushDeviceId,
  // Only Expo push tokens: the server sends whatever is stored here to Expo's push API.
  pushToken: TrimmedNonEmptyString.check(
    Schema.isMaxLength(256),
    Schema.isPattern(/^Expo(?:nent)?PushToken\[[^\]\s]+\]$/),
  ),
});

/** @public */
export type MobilePushRegistration = typeof MobilePushRegistration.Type;

/** @public */
export const MobilePushUnregistration = Schema.Struct({
  deviceId: MobilePushDeviceId,
});

/** @public */
export type MobilePushUnregistration = typeof MobilePushUnregistration.Type;
