const MAX_LENGTH = 100;

/** What others see of someone. People may sign up with their address as their name; it stays private. */
export const displayNameOf = (name: string): string =>
  name.split("@")[0]!.trim().slice(0, MAX_LENGTH).toWellFormed() || "Unnamed";
