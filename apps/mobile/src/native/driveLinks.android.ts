import { requireOptionalNativeModule } from "expo";
import type { DriveLinkControls } from "./driveLinks";

export const driveLinkControls = requireOptionalNativeModule<DriveLinkControls>("T3NativeControls");
