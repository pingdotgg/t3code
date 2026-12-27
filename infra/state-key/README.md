# Alchemy state key

The relay and task-cache stacks keep their Alchemy state in Cloudflare. Their secrets (the cloud mint
private key, minted API tokens, random signing secrets) are sealed client-side before they reach the
store: each stage gets data keys from the AWS KMS key this stack owns, bound to its stack and stage
through the KMS encryption context. Reading a secret from state then takes `kms:Decrypt` on this key,
and every decrypt is logged in CloudTrail. Values that aren't secrets stay readable, so plans and
`alchemy state` keep working.

`T3StateKey` provisions:

- the KMS key (`alias/t3code-alchemy-state`, yearly rotation, `RemovalPolicy.protect()`),
- the GitHub Actions OIDC provider (adopted if the account already has one),
- one IAM role per GitHub environment that deploys relay stages. Each role may only open its own
  stages: `production` → `prod`, `relay-staging` → `staging`, `relay-preview` and
  `relay-preview-cleanup` → `pr-*`.

It lives apart from the stacks it protects because their state can't load until the key exists, and
so that a CI deploy role can never widen its own access.

## Deploy

This stack is deployed by an account administrator, never from CI:

```sh
aws sso login
cd infra/state-key
vp exec alchemy deploy --stage prod
```

Then set each GitHub environment's `ALCHEMY_STATE_ROLE_ARN` variable to its role from the `roles`
output (`vp exec alchemy state read T3StateKey/prod/output`).

Never delete the key: every sealed secret becomes unreadable. To stop encrypting, deploy each stage
with `AWS.stateEncryption({ disable: true })` first, then remove the layer.
