/**
 * fx's server entry: the driver the server registers.
 *
 * @module provider-fx/server
 */
export { FxDriver, type FxDriverEnv } from "./server/driver.ts";
export { supportsFxInstall } from "./server/maintenance.ts";
export { type FxAdapterDriverEnv } from "./server/adapter.ts";
