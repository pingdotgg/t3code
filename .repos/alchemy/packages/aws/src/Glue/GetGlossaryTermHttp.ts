import * as glue from "@distilled.cloud/aws/glue";
import * as Layer from "effect/Layer";
import { makeGlueGlossaryHttpBinding } from "./BindingHttp.ts";
import { GetGlossaryTerm } from "./GetGlossaryTerm.ts";

export const GetGlossaryTermHttp = Layer.effect(
  GetGlossaryTerm,
  makeGlueGlossaryHttpBinding({
    tag: "AWS.Glue.GetGlossaryTerm",
    operation: glue.getGlossaryTerm,
    actions: ["glue:GetGlossaryTerm"],
  }),
);
