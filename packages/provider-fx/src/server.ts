/**
 * fx's server entry: the driver the server registers.
 *
 * @module provider-fx/server
 */
export { FxDriver, FxManagedInstallation, type FxDriverEnv } from "./server/driver.ts";
export { fetchLatestFxVersion, supportsLatestFx } from "./server/maintenance.ts";
export { type FxAdapterV2DriverEnv } from "./server/adapter.ts";
