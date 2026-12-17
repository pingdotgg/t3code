import * as s3tables from "@distilled.cloud/aws/s3tables";
import * as Layer from "effect/Layer";
import { makeS3TablesTableHttpBinding } from "./BindingHttp.ts";
import { GetChannel } from "./GetChannel.ts";

export const GetChannelHttp = Layer.effect(
  GetChannel,
  makeS3TablesTableHttpBinding({
    tag: "AWS.S3Tables.GetChannel",
    operation: s3tables.getChannel,
    by: "arn",
    actions: ["s3tables:GetChannel"],
  }),
);
