/**
 * Constants of the AWS auth provider that runtime code needs. Kept apart from
 * `AuthProvider.ts`, which pulls in the profile and credential stores a
 * deployed runtime must not bundle.
 */

export const AWS_AUTH_PROVIDER_NAME = "AWS";
