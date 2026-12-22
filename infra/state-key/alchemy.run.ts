import * as AWS from "@alchemy.run/aws";
import * as Cloudflare from "@alchemy.run/cloudflare";
import * as Alchemy from "alchemy";
import { adopt } from "alchemy/AdoptPolicy";
import * as RemovalPolicy from "alchemy/RemovalPolicy";
import * as Effect from "effect/Effect";

/** The KMS alias the relay and task-cache stacks pass to `AWS.stateEncryption`. */
export const STATE_KEY_ALIAS = "alias/t3code-alchemy-state";

const REPOSITORY = "pingdotgg/t3code";
const GITHUB_OIDC_HOST = "token.actions.githubusercontent.com";

/**
 * GitHub environments whose jobs read or write sealed relay state, and the stages they may open.
 * Each gets its own role so a preview job can never unwrap a production data key.
 */
const DEPLOY_ENVIRONMENTS = {
  production: { stack: "T3CodeRelay", stage: "prod" },
  "relay-staging": { stack: "T3CodeRelay", stage: "staging" },
  "relay-preview": { stack: "T3CodeRelay", stage: "pr-*" },
  "relay-preview-cleanup": { stack: "T3CodeRelay", stage: "pr-*" },
} as const;

export default Alchemy.Stack(
  "T3StateKey",
  {
    providers: AWS.providers(),
    // Holds only ARNs and role names, so it needs no encryption of its own.
    state: Cloudflare.state(),
  },
  Effect.gen(function* () {
    // Losing the key loses every sealed secret, so it can never be planned away.
    const key = yield* AWS.KMS.Key("StateKey", {
      description: "Encrypts secrets in T3 Code's Alchemy state (client-side, per-stage data keys)",
      enableKeyRotation: true,
      deletionWindow: "30 days",
    }).pipe(RemovalPolicy.protect());
    const alias = yield* AWS.KMS.Alias("StateKeyAlias", {
      aliasName: STATE_KEY_ALIAS,
      targetKeyId: key.keyId,
    });

    // An account holds one provider per issuer URL; adopt it if another stack created it.
    const github = yield* AWS.IAM.OpenIDConnectProvider("GitHubActions", {
      url: `https://${GITHUB_OIDC_HOST}`,
      clientIDList: ["sts.amazonaws.com"],
    }).pipe(adopt(true), RemovalPolicy.retain());

    const roles = yield* Effect.forEach(
      Object.entries(DEPLOY_ENVIRONMENTS),
      ([environment, { stack, stage }]) =>
        AWS.IAM.Role(`StateRole-${environment}`, {
          roleName: `t3code-alchemy-state-${environment}`,
          description: `Opens Alchemy state for ${stack}/${stage} from the ${environment} GitHub environment`,
          maxSessionDuration: "1 hour",
          assumeRolePolicyDocument: {
            Version: "2012-10-17",
            Statement: [
              {
                Effect: "Allow",
                Principal: { Federated: github.openIDConnectProviderArn },
                Action: ["sts:AssumeRoleWithWebIdentity"],
                Condition: {
                  StringEquals: {
                    [`${GITHUB_OIDC_HOST}:aud`]: "sts.amazonaws.com",
                    [`${GITHUB_OIDC_HOST}:sub`]: `repo:${REPOSITORY}:environment:${environment}`,
                  },
                },
              },
            ],
          },
          inlinePolicies: {
            StateKey: {
              Version: "2012-10-17",
              Statement: [
                // AWS.stateEncryption resolves the alias before minting or unwrapping keys.
                { Effect: "Allow", Action: ["kms:DescribeKey"], Resource: key.keyArn },
                {
                  Effect: "Allow",
                  Action: ["kms:GenerateDataKey", "kms:Decrypt"],
                  Resource: key.keyArn,
                  Condition: {
                    StringEquals: { "kms:EncryptionContext:alchemy:stack": stack },
                    StringLike: { "kms:EncryptionContext:alchemy:stage": stage },
                  },
                },
              ],
            },
          },
        }).pipe(Effect.map((role) => [environment, role.roleArn] as const)),
    );

    return { keyArn: key.keyArn, alias: alias.aliasName, roles: Object.fromEntries(roles) };
  }),
);
