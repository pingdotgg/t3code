import * as glue from "@distilled.cloud/aws/glue";
import * as Layer from "effect/Layer";
import { makeGlueGlossaryHttpBinding } from "./BindingHttp.ts";
import { GetGlossary } from "./GetGlossary.ts";

export const GetGlossaryHttp = Layer.effect(
  GetGlossary,
  makeGlueGlossaryHttpBinding({
    tag: "AWS.Glue.GetGlossary",
    operation: glue.getGlossary,
    actions: ["glue:GetGlossary"],
    inject: "Identifier",
  }),
);
