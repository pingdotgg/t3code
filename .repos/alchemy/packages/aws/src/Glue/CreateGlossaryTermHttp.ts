import * as glue from "@distilled.cloud/aws/glue";
import * as Layer from "effect/Layer";
import { makeGlueGlossaryHttpBinding } from "./BindingHttp.ts";
import { CreateGlossaryTerm } from "./CreateGlossaryTerm.ts";

export const CreateGlossaryTermHttp = Layer.effect(
  CreateGlossaryTerm,
  makeGlueGlossaryHttpBinding({
    tag: "AWS.Glue.CreateGlossaryTerm",
    operation: glue.createGlossaryTerm,
    actions: ["glue:CreateGlossaryTerm"],
    inject: "GlossaryIdentifier",
  }),
);
