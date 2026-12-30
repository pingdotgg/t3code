import * as glue from "@distilled.cloud/aws/glue";
import * as Layer from "effect/Layer";
import { makeGlueGlossaryHttpBinding } from "./BindingHttp.ts";
import { DeleteGlossaryTerm } from "./DeleteGlossaryTerm.ts";

export const DeleteGlossaryTermHttp = Layer.effect(
  DeleteGlossaryTerm,
  makeGlueGlossaryHttpBinding({
    tag: "AWS.Glue.DeleteGlossaryTerm",
    operation: glue.deleteGlossaryTerm,
    actions: ["glue:DeleteGlossaryTerm"],
  }),
);
