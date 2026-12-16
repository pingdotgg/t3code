import * as glue from "@distilled.cloud/aws/glue";
import * as Layer from "effect/Layer";
import { makeGlueGlossaryHttpBinding } from "./BindingHttp.ts";
import { UpdateGlossaryTerm } from "./UpdateGlossaryTerm.ts";

export const UpdateGlossaryTermHttp = Layer.effect(
  UpdateGlossaryTerm,
  makeGlueGlossaryHttpBinding({
    tag: "AWS.Glue.UpdateGlossaryTerm",
    operation: glue.updateGlossaryTerm,
    actions: ["glue:UpdateGlossaryTerm"],
  }),
);
