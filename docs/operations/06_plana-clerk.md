# Plana: Clerk and the organization admin

Plana signs in through one Clerk application. This page covers what Plana adds on top of upstream's [Clerk setup](./02_connect-setup.md#clerk-setup). Do upstream's steps by hand first: the CLI OAuth application, the `t3-relay` JWT template and desktop redirects. The setup script below makes the relay's webhook.

## Terms

- **Organization**: a customer company in Clerk. It is the unit of the company policy and of shared Executor access.
- **Sandbox**: one persistent Daytona container per user, which hosts their own T3 Code environment.
- **Company policy**: upstream's managed policy document, served per organization. It sets defaults, locks settings, pins provider environment and arguments, sets branding, and hides named UI areas.
- **Executor**: Plana's self-hosted MCP gateway, which gives sandboxes customer apps and scoped integrations.

## Instances

- Clerk app **Genova-Pilot** (`app_3MxhcvQyHjLDKrKGqZ8tpjU6sJT`). Its development instance is `flying-lab-2494`. Production is on `dashboard.planasolutions.ai`: Frontend API `clerk.dashboard.planasolutions.ai`, account portal `accounts.dashboard.planasolutions.ai`.
- Clerk's five CNAME records are in Cloudflare as DNS only. Don't add the `_dmarc.dashboard` TXT record Clerk suggests: the parent `planasolutions.ai` policy (`p=quarantine`) already covers the subdomain and is stricter.
- The Clerk app **Plana T3 Connect Test** belongs to T3 Cloud, not Plana. Leave it alone.
- Users, organizations, sign-in provider credentials and webhooks don't carry over from development. Every user has to be invited again.

## What Plana adds

Each customer is one Clerk organization. Its id (`org_…`) is the policy service's `orgId`. Sign-up is invite-only.

- [`infra/plana/clerk/instance-config.json`](../../infra/plana/clerk/instance-config.json): restricted (invite-only) sign-up, email sign-in only (Google and Microsoft off), organizations on, at most 20 members per organization. Twenty is the most the Hobby plan allows without the B2B add-on.
- The `t3-relay` template also carries `org_id` and `org_role`. The policy service accepts a Clerk token only when `org_role` is `org:admin` and `org_id` is the organization in the URL.
- The relay's webhook gets `user.created` as well as `user.deleted`. The relay then makes and links a new user's sandbox before their first launch, instead of when the app first asks for it.
- In the dashboard, under **Organizations → Settings**, turn off **Allow user-created organizations**, so only Plana creates customer organizations.
- The Hobby plan covers restricted sign-up and organizations, but not the email allowlist. Clerk refuses to deploy an app whose development instance has the allowlist on, so leave it off in development too.

[`infra/plana/scripts/clerk-setup.ts`](../../infra/plana/scripts/clerk-setup.ts) applies the config file, adds the two claims to the template (keeping any others), and creates customer organizations. With `--webhook-url https://<relay>/v1/webhooks/clerk` it also makes or updates the relay's webhook, and `--webhook-secret-out <file>` writes its signing secret as a `.env` line for the stage's `/relay` `CLERK_WEBHOOK_SIGNING_SECRET` (`infisical secrets set --file`); delete the file after, and redeploy the relay. It runs the official Clerk CLI and writes nothing without `--apply`. Re-running it changes only what differs. Run it from `infra/plana` after `npx clerk@4.6.0 auth login`:

```sh
export CLERK_APP_ID=app_3MxhcvQyHjLDKrKGqZ8tpjU6sJT CLERK_INSTANCE=prod
node scripts/clerk-setup.ts --customer genova=Genova
node scripts/clerk-setup.ts --customer genova=Genova --apply
```

Without a Clerk login, export the instance's `CLERK_SECRET_KEY` from Infisical instead, and leave `CLERK_APP_ID` unset. Never put the key on the command line, in chat or in a file in the repo. With only a secret key, the script can't set the sign-up mode; set it in the dashboard.

Invite each customer admin to their organization with the admin role, then check the invite in a private window:

```sh
npx clerk@4.6.0 api --app app_3MxhcvQyHjLDKrKGqZ8tpjU6sJT --instance prod -X POST /organizations/<org id>/invitations \
  -d '{"email_address":"<email>","inviter_user_id":"<your user id>","role":"org:admin"}' --yes
```

## Editing the company policy

**Edit company policy** at the top of Settings asks Clerk for a `t3-relay` token for the organization being edited and sends it to the policy service as the bearer. It first makes that organization the session's active one, because Clerk JS ignores `organizationId` for template tokens. The button shows only for users who are an admin of at least one organization, and lists only those organizations.

The web build needs `VITE_PLANA_POLICY_URL`: `https://policy.planasolutions.ai` in production, or the `plana-policy-api-dev` workers.dev address for dev. It also needs upstream's Clerk and relay values. Without them, the button doesn't show. The policy service answers any origin, because every route needs a bearer token, and desktop strips its `Origin` on remote requests.

## The starting policy

The policy service creates a new organization's policy from [`packages/shared/src/planaStartingPolicy.ts`](../../packages/shared/src/planaStartingPolicy.ts) the first time it is read. It is Plana's look as ordinary policy entries: the name and logo, the hidden surfaces, `defaultTheme` locked to the published `plana` theme, and client defaults such as Swedish and one-line sidebar rows. An admin changes or removes them under **Edit company policy** like any other entry. A web build with `VITE_PLANA_POLICY_URL` shows the same policy before anyone signs in, until the organization's own policy arrives.
