import * as glue from "@distilled.cloud/aws/glue";
import * as Layer from "effect/Layer";
import { makeGlueGlossaryHttpBinding } from "./BindingHttp.ts";
import { UpdateGlossary } from "./UpdateGlossary.ts";

export const UpdateGlossaryHttp = Layer.effect(
  UpdateGlossary,
  makeGlueGlossaryHttpBinding({
    tag: "AWS.Glue.UpdateGlossary",
    operation: glue.updateGlossary,
    actions: ["glue:UpdateGlossary"],
    inject: "Identifier",
  }),
);
