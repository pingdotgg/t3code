import * as Layer from "effect/Layer";
import {
  ConnectionDriver,
  ConnectionRouteOrder,
} from "../../../packages/client-runtime/src/connection/driver.ts";
import { fakeDriver } from "./fakeEnvironment";

export { ConnectionRouteOrder };
export const layer = Layer.succeed(ConnectionDriver, fakeDriver);
