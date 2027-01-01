// Shared by the dependency-free collector and the Worker's report schema; keep both bounded.
export const missReasons = [
  "cold",
  "directory",
  "content",
  "config",
  "remote_denied",
  "remote_unavailable",
  "remote_failed",
  "unknown",
] as const;
export const uploadFailures = ["denied", "unavailable", "failed"] as const;
export type MissReason = (typeof missReasons)[number];
export type UploadFailure = (typeof uploadFailures)[number];
