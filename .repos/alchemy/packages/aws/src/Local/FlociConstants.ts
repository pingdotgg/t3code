/**
 * Constants of the local AWS emulator (floci) that runtime code needs. Kept
 * apart from `Floci.ts`, which pulls in the Docker machinery a deployed
 * runtime must not bundle.
 */

/** Default gateway port of the local AWS emulator (LocalStack-compatible). */
export const DEFAULT_FLOCI_PORT = 4566;

export const DEFAULT_LOCAL_ENDPOINT = `http://localhost:${DEFAULT_FLOCI_PORT}`;

/**
 * Dummy account stamped on every floci environment.
 * A custom `AWS_ENDPOINT_URL` on env/sso/login credentials does NOT use this —
 * those keep the real account from STS / `AWS_ACCOUNT_ID`.
 */
export const LOCAL_ACCOUNT_ID = "000000000000";
