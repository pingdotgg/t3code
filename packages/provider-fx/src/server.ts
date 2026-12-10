/**
 * fx's server entry: the driver the server registers.
 *
 * @module provider-fx/server
 */
export {
  FxDriver,
  FxManagedInstallation,
  type FxDriverEnv,
  type FxManagedExecutable,
  type FxManagedInstallationService,
} from "./server/driver.ts";
export { type FxAdapterV2DriverEnv } from "./server/adapter.ts";
