// Raise it in the same PR as a host change that an older phone would break on. Raise the
// host's `KIN_MIN_PHONE_LEVEL` only once a build carrying it is installable, or every phone
// is told to update to a build nobody can get yet.
export const KIN_APP_LEVEL = 2;
