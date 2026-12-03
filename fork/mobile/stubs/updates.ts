// Stands in for expo-updates (fork/mobile/metro.cjs): the App Store's updates are the only ones.
export const isEnabled = false;
export const readLogEntriesAsync = async () => [];
export const checkForUpdateAsync = async () => ({
  isAvailable: false,
  isRollBackToEmbedded: false,
});
export const fetchUpdateAsync = async () => ({ isNew: false, isRollBackToEmbedded: false });
export const reloadAsync = async () => {};
