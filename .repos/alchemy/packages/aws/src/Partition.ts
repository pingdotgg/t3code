import { partition } from "@distilled.cloud/s3/rules-engine/aws-functions";

/**
 * An AWS partition: the first segment after `arn:` in every ARN, e.g. `aws`,
 * `aws-cn`, `aws-us-gov` or `aws-eusc` (the AWS European Sovereign Cloud).
 */
export type Partition =
  | "aws"
  | "aws-cn"
  | "aws-us-gov"
  | "aws-iso"
  | "aws-iso-b"
  | "aws-iso-e"
  | "aws-iso-f"
  | "aws-eusc";

/**
 * The partition a region belongs to, from the `partitions.json` distilled's
 * endpoint rules resolve hosts with, so an ARN always names the partition its
 * endpoint is in. An unknown region falls back to `aws`, as the rules do.
 */
const partitionFor = (region: string) => partition(region)!;

/**
 * The partition a region belongs to, e.g. `partitionOf("eusc-de-east-1")` is
 * `"aws-eusc"`.
 */
export const partitionOf = (region: string): Partition => partitionFor(region).name as Partition;

/**
 * The partition an ARN names, e.g.
 * `partitionOfArn("arn:aws-eusc:cloudfront::123456789012:distribution/E1")` is
 * `"aws-eusc"`.
 */
export const partitionOfArn = (arn: string): Partition => arn.split(":")[1] as Partition;

/**
 * The DNS suffix of service endpoints in a region's partition, e.g.
 * `dnsSuffixOf("eusc-de-east-1")` is `"amazonaws.eu"`.
 */
export const dnsSuffixOf = (region: string): string => partitionFor(region).dnsSuffix;

/**
 * The region a global service is served from in a region's partition, e.g.
 * `globalRegionOf("eu-central-1")` is `"us-east-1"` and
 * `globalRegionOf("eusc-de-east-1")` is `"eusc-de-east-1"`.
 */
export const globalRegionOf = (region: string): string => partitionFor(region).implicitGlobalRegion;

/**
 * The ARN of an AWS managed IAM policy in `partition`, e.g.
 * `managedPolicyArn("aws-eusc", "service-role/AWSLambdaBasicExecutionRole")`.
 */
export const managedPolicyArn = (partition: Partition, name: string) =>
  `arn:${partition}:iam::aws:policy/${name}`;

/**
 * The Route 53 hosted zone ID that alias records pointing at a CloudFront
 * distribution use in `partition`. Partitions without CloudFront fall back to
 * the commercial zone.
 */
export const cloudFrontHostedZoneId = (partition: Partition): string => {
  switch (partition) {
    case "aws-cn":
      // https://docs.amazonaws.cn/en_us/aws/latest/userguide/route53.html
      return "Z3RFFRIM2A3IF5";
    case "aws-eusc":
      // https://docs.aws.eu/esc/latest/userguide/route53.html
      return "Z02010231DDS20FNRTLEC";
    default:
      // https://docs.aws.amazon.com/Route53/latest/APIReference/API_AliasTarget.html
      return "Z2FDTNDATAQYW2";
  }
};
