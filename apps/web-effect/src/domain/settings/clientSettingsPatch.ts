import { ClientSettingsSchema } from "@t3tools/contracts/settings";
import * as Schema from "effect/Schema";
import * as Struct from "effect/Struct";

/** Any subset of the client settings, as a schema for messages that carry a patch. */
export const ClientSettingsPatch = ClientSettingsSchema.mapFields(Struct.map(Schema.optionalKey));
export type ClientSettingsPatch = typeof ClientSettingsPatch.Type;
