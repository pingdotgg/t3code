import * as glue from "@distilled.cloud/aws/glue";
import * as Layer from "effect/Layer";
import { makeGlueGlossaryHttpBinding } from "./BindingHttp.ts";
import { ListGlossaryTerms } from "./ListGlossaryTerms.ts";

export const ListGlossaryTermsHttp = Layer.effect(
  ListGlossaryTerms,
  makeGlueGlossaryHttpBinding({
    tag: "AWS.Glue.ListGlossaryTerms",
    operation: glue.listGlossaryTerms,
    actions: ["glue:ListGlossaryTerms"],
    inject: "GlossaryIdentifier",
  }),
);
