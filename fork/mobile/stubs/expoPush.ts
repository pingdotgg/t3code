/** Stands in for expo-notifications' use of Expo's push service: this app's notifications come from its own servers. */
export async function getExpoPushTokenAsync(): Promise<never> {
  throw new Error("This app has no Expo push token.");
}
export async function setAutoServerRegistrationEnabledAsync(): Promise<void> {}
export async function __handlePersistedRegistrationInfoAsync(): Promise<void> {}
