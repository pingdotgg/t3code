/**
 * J4 Code ships without T3 Connect, so this is `false` in every build. Only the tests of the
 * dormant upstream Connect code turn it on, through `enableConnectForTests.ts`.
 */
export const connectAvailability = { available: false };
