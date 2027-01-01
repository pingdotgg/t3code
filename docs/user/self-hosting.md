# Host your own CabriCode Cloud

CabriCode Cloud gives your team accounts, organizations, shared issues, and access to your machines from anywhere. You run it on your own server. It is optional: without it, CabriCode works on one machine, over your local network, and over Tailscale.

You need:

- A Linux server with a public address, [Docker](https://docs.docker.com/engine/install/) with Compose, and Git. Building the images needs about 8 GB of memory.
- TCP ports 80 and 443 open to the internet, and UDP 443 for HTTP/3. If you can't open ports, see [Behind home NAT](#behind-home-nat-cloudflare-tunnel).
- A domain whose DNS you can edit, and an API token for its DNS provider.

These steps use `example.com`. Put your own domain in its place.

## 1. Create the DNS records

Point three names at the server:

| Name                    | What it serves                                                 |
| ----------------------- | -------------------------------------------------------------- |
| `cloud.example.com`     | The web app, and the address your apps and machines connect to |
| `admin.example.com`     | The administration dashboard                                   |
| `*.tunnels.example.com` | Your machines, each on a name of its own                       |

The third record is a wildcard. If you can, use a separate domain for it, such as `*.example-tunnels.com`. A page served from one of your machines then can't pass for a part of `example.com` in the browser.

## 2. Fill in the settings

```bash
git clone https://github.com/ElCabrii/CabriCode.git
cd CabriCode/deploy
cp .env.example .env
chmod 600 .env
```

Edit `.env`:

- **The three names**: `CLOUD_DOMAIN`, `CABRICODE_ADMIN_DOMAIN`, and `TUNNEL_BASE_DOMAIN`. Leave the `*.` out of the last one.
- **Three secrets**: `POSTGRES_PASSWORD`, `BETTER_AUTH_SECRET`, and `CABRICODE_BOOTSTRAP_SECRET`. Run `openssl rand -hex 32` once for each.
- **The DNS token**: `CADDY_DNS_TOKEN`, which must be able to edit the records of the tunnel domain. For a provider other than Cloudflare, set `CADDY_DNS_PROVIDER` to the name of its [Caddy module](https://github.com/caddy-dns).

> Keep a copy of `BETTER_AUTH_SECRET` somewhere safe, and don't replace it in place. See [Backups](#backups) and [Change the secrets](#change-the-secrets).

## 3. Start it

```bash
docker compose up -d --build
```

The first build takes several minutes. Then `docker compose ps` lists every service as healthy, except `migrate`, which prepares the database and stops. Certificates are requested on the first start, so give them a minute.

## 4. Create the first administrator

Open `https://cloud.example.com/setup`. Enter `CABRICODE_BOOTSTRAP_SECRET`, your name, email address and password, and a name for your organization. This account is the **superadmin**: it manages the whole server. The page works once.

Sign in to `https://admin.example.com` with the same email address and password.

## 5. Invite your team

Only people you invite can create an account. In the dashboard, open **Organizations**, invite an email address, and send that person the link it shows. CabriCode sends no email itself.

You can also create an account with a temporary password in **Users**. Pass the password on privately, and ask the person to change it. Pick an organization for them, or invite them to one later.

Only a superadmin can create organizations, under **Organizations**. Nobody gets one of their own: until someone is in an organization as a member, admin, or owner, they can't link machines.

| Role in an organization | What it allows                                                      |
| ----------------------- | ------------------------------------------------------------------- |
| Viewer                  | Read issues and shared conversations                                |
| Member                  | Also write issues, share conversations, and link machines           |
| Admin                   | Also manage members, issue settings, and access to machines         |
| Owner                   | Also manage other owners. An organization always keeps at least one |

Belonging to an organization gives nobody access to another person's machine. [Give access to one machine](./remote-access.md#give-other-people-access) instead. That access can end by itself after a time you choose.

Owners and admins can set limits for their organization under **Organizations > Settings**: whether shared conversations may have public links and for how long, how long access to a machine may last, whether members and viewers may use API keys, and **Enforce sandbox-only sharing**.

With **Enforce sandbox-only sharing**, people run agents only on machines they own, such as a sandbox they launched. Operate and Admin access is refused on every machine, sandboxes included, and access of that kind that you gave earlier stops working until you turn the setting off. [Rules that hand issues to agents](#hand-issues-to-agents) reach an org-owned machine only when whoever it belongs to made the rule and starts it. **Connect**, which is read-only, can still be given. Turning the setting on disconnects everyone with Operate or Admin access and cancels what they had waiting.

**Guest sharing** on the same page is about [guest links](./remote-access.md#guest-links), which let someone without an account follow one conversation. You can turn them off, make them read-only, and limit how many are open on a machine and for how long. The machines linked to your organization enforce this. Links that are already open can still be read until they expire, at most 24 hours after they were made. While a machine cannot reach the cloud, it keeps to the last limits it received.

### Work on a thread together

People who can use the same machine see who else has a thread open, and from which device a teammate sent a message. This shows only names, never email addresses.

To ask someone to take a look, open a thread's menu and choose **Hand off to a teammate**. Pick a person or a [team](./remote-access.md#give-other-people-access), and write what they should look at. It appears under **Handoffs** in their app: the inbox icon at the bottom of the sidebar, or **Settings** on a phone. There they open the thread, tell you they have seen it, or resolve it.

A handoff does not give access to the machine. If your teammate cannot open the thread, [give them access](./remote-access.md#give-other-people-access) first.

## 6. Link your machines

On each machine that runs agents, tell CabriCode where your cloud is, then connect:

```bash
mkdir -p ~/.cabricode
echo 'T3CODE_RELAY_URL=https://cloud.example.com' >> ~/.cabricode/service.env
export T3CODE_RELAY_URL=https://cloud.example.com
cabricode connect
```

The command signs you in, sets up the background service, and links the machine. On a machine without a browser it prints a code to approve on your phone or laptop. The machine only makes outgoing connections, so it needs no open port.

Then open `https://cloud.example.com` on any device and sign in. Your machines are listed there. Check one with `cabricode connect status`.

### Point your apps at the cloud

- **Web app**: nothing to do. It uses the address it is served from.
- **`cabricode` command**: set `T3CODE_RELAY_URL` as above, and add the `export` line to your shell profile.
- **Desktop and mobile apps**: the address is part of the build. Copy `.env.example` in the root of the repository to `.env`, set `T3CODE_RELAY_URL` and `T3CODE_HOSTED_APP_URL` to `https://cloud.example.com`, then [build the app](https://github.com/ElCabrii/CabriCode/blob/main/docs/operations/00_development.md).

## Sign in with your identity provider

People can sign in with any provider that supports OpenID Connect, such as Microsoft Entra ID, Okta, Google Workspace, Keycloak, or Authentik. For one that only supports SAML 2.0, see [below](#use-a-saml-20-provider).

1. Choose a provider ID, such as `acme`. It is part of the redirect URL and can't change later.
2. In your identity provider, register a web application. Its redirect URL ends in the provider ID: `https://cloud.example.com/api/auth/callback/acme`. Copy its client ID and secret.
3. In the dashboard, open **Single sign-on** (`https://admin.example.com/sso`) and choose **Add provider**. Pick yours at the top: that fills in the issuer's pattern, scopes, group claim, and email setting, and shows what to set up on the other side. Replace the parts in braces. Then enter the provider ID, the issuer address, the client ID and secret, and the email domains that may sign in.
4. Optionally, choose an organization and role for people who sign in for the first time. Without one, a new person needs an invitation from a superadmin before they can sign in this way. Then sign out and try it.

The email domains are required, so that a provider that serves many companies, such as Google, lets in only yours. The issuer can't change later either: add a new provider instead.

**Trust email addresses the provider does not mark as verified** is needed for Microsoft Entra ID. Turn it on only if your administrators alone decide which address each account has. Otherwise someone could sign in as another person.

The provider also signs people in to the dashboard. It needs no second redirect URL, but `https://admin.example.com` has to be in `CABRICODE_WEB_ORIGINS`, which it is unless you changed that setting. The same sign-in signs you in to `https://cloud.example.com`, so on a shared computer sign out of both.

The dashboard takes passwords as well, so that you can still get in when the provider is down. Keep a password on at least one superadmin account.

### Use a SAML 2.0 provider

1. In the dashboard, open **Single sign-on**, then **SAML 2.0**, and choose **Add SAML provider**. Choose a provider ID, such as `acme`. It can't change later.
2. The form now shows the addresses your identity provider asks for. Copy them into a new SAML application there:
   - **SP entity ID** (also called audience): `https://cloud.example.com/v1/auth/saml/acme/metadata`
   - **ACS URL** (also called reply URL or single sign-on URL): `https://cloud.example.com/v1/auth/saml/acme/acs`
   - Some providers read both from the **SP metadata XML URL**, which answers once the provider is saved.
3. Have it sign the assertion or the response with SHA-256, but not both, and leave encryption off. Okta signs both by default: under the advanced settings, set **Response** to **Unsigned**.
4. Have it send the email address, as the name ID or as an attribute called `email`.
5. Copy its entity ID, its single sign-on URL, and its signing certificate back into the form, and enter the email domains that may sign in. Name only domains your organization owns: the provider's word counts for every address in them.

Start each sign-in at CabriCode. A tile on your identity provider's own page doesn't work. To offer one, let it open `https://app.example.com/sign-in`.

The table shows when the certificate expires. When your provider changes it, paste the new one under **Edit**. Until then, sign-ins fail.

### Require single sign-on

Turn on **Enforce SSO for these domains** in the provider's settings. People with an address in its domains can then no longer sign in or sign up with a password. Try the provider yourself first.

- Superadmins can still use their password, so that a broken provider locks nobody out for good.
- Organization owners and admins in these domains open the dashboard with **Continue with** and the provider's name.
- Whoever is signed in stays signed in. To end that, use **Revoke sessions** under **Users**.

### Give roles by group

Under **Group mappings**, choose which group of your provider gives which role in which organization. CabriCode applies them each time someone signs in. If several groups match, the highest role counts.

- For SAML, enter the attribute that lists the groups under **Group attribute**.
- For OpenID Connect, your provider has to send the groups in the ID token. If the claim isn't called `groups`, enter its name under **Group claim**. Microsoft Entra ID sends each group's object ID instead of its name, so enter that.
- Someone who loses a group keeps the membership. Use SCIM, below, to remove people automatically.
- Owners are never changed.

## Ask for a second factor

People who sign in with a password can protect their account with an authenticator app. In the web, desktop, or mobile app they open their account's **Security** page (**Password and sessions** on a phone) and choose to set up **Two-factor authentication**. They get ten backup codes, which are shown once. Each signs them in once without the app.

An organization can require it, and can ask for a new sign-in from time to time. Both are in the organization's settings in the dashboard:

- **Require 2FA for password users:** members who signed in with a password and have no second factor can't open the organization's issues, machines, and shared conversations until they set one up. People who use your identity provider aren't affected: set it up there.
- **Max session lifetime:** members whose sign-in is older than this many days have to sign out and in again. API keys and linked machines keep working.

Superadmins can always open the dashboard, so that they can take a setting back.

### When someone loses their authenticator app

1. They sign in with a backup code and set it up again.
2. Without backup codes, a superadmin opens **Users** and chooses **Reset 2FA**. Make sure it is really them who asks. This signs them out everywhere, and afterwards their password alone signs them in.
3. If the only superadmin is locked out, remove their second factor in the database, on the server:

   ```sh
   docker compose exec postgres psql -U cabricode -d cabricode -c "delete from cabricode_user_mfa where user_id = (select id from \"user\" where email = 'you@example.com')"
   ```

## Add and remove people automatically

With SCIM 2.0, your identity provider creates accounts, and whoever it deactivates loses access at once: sessions, API keys, and connections to machines.

1. In the dashboard, open **Single sign-on**, then **SCIM provisioning**, and choose **Create SCIM token**. An organization's owners can create one for their organization, and a superadmin also for the whole instance. Copy the token: it is shown only once.
2. Enter the token and the SCIM base URL, `https://cloud.example.com/v1/scim/v2`, in your identity provider:
   - **Okta**: add SCIM provisioning to your app integration. The unique identifier field is `userName`, and the authentication mode is **HTTP Header**. Turn on creating, updating, and deactivating users, and **Push Groups** if you want groups.
   - **Microsoft Entra ID**: in your enterprise application, open **Provisioning** and choose **Automatic**. The base URL is the **Tenant URL**, and the token is the **Secret Token**. Map `userName` to the attribute that holds the person's email address.
3. Assign one person, and check that they appear in the dashboard.

What to expect:

- People get an account without a password, so set up single sign-on first, with your domain and your organization. Accounts created earlier have an unconfirmed address, which single sign-on doesn't accept: a superadmin has to delete them so that your provider can create them again.
- An organization's token can change someone's address only to a domain that your single sign-on brings into the organization. A new address signs the person out everywhere and ends their API keys.
- An organization's token never changes, deactivates, or deletes an owner of the organization. Do that in the dashboard.
- If an address already has an account outside the organization, creating it fails. Invite that person instead.
- An organization's token removes people from that organization. Their account is disabled too, unless they belong to another organization. For people who do, it changes only the membership, not their name or address.
- Deactivating the last superadmin, or the last owner of an organization with other members, is refused. Make someone else owner first.
- Someone whom a superadmin banned stays banned.
- After an organization's token deletes someone, it can't bring them back: unban them under **Users** and invite them again. Someone who was only deactivated comes back when you activate them.
- Members of a group get the role `member`. Your provider can set another one with the group attribute `urn:cabricode:params:scim:schemas:extension:role:1.0:Group:mappedRole`: `admin`, `member`, or `viewer`.

## Manage your machines with a policy

A policy limits what CabriCode may do on your organization's machines: permission modes, providers, remote access, updates, and more. An organization's owners and admins set it in the dashboard under **Policies**.

1. Under **Policy rules**, choose the rules and select **Save & publish**. Anyone who knows the policy URL can read the policy, so keep passwords and tokens out of it.
2. Under **Signing keys & MDM deploy**, download the bootstrap file in **one** form: `policy.json`, a macOS profile, or a Windows registry file. A machine with two doesn't start.
3. Try it on one machine: install the file, restart CabriCode, and run `cabricode policy show`. It prints the same fingerprint as the dashboard.
4. Install the file on the other machines. Later changes reach them the next time CabriCode starts.
5. Check **Environments**. **Drift** means that a machine still runs an older policy, so restart CabriCode there. **Unmanaged** means that it has no policy file.

A machine that can't download the policy applies the last one it saved. Without a saved one, it doesn't start.

**To lift a policy**, publish one without any rules, or take the bootstrap file off the machines. Removing the policy in the dashboard, or suspending the organization, isn't enough: machines keep the last policy they saved, and new ones don't start.

**To change the signing key**, choose **Rotate signing key**, install the new bootstrap file on every machine, and then revoke the old key. Until a machine has the new file, it stays on the policy it saved, and a new machine doesn't start with the old file.

### Give machines the same MCP servers

Under **Policies → MCP catalog**, list the MCP servers your organization uses, choose a mode, and select **Sync & publish to policy**. Machines follow it the next time CabriCode starts.

- **Unrestricted** gives everyone your servers, and people can add their own beside them.
- **Allowlist only** leaves just your servers. People can't add others in CabriCode, in a project either. Servers in an agent's own config file, such as `.mcp.json`, aren't covered.
- Anyone can read the policy, so write secrets as `${GITHUB_TOKEN}`. Each machine fills in its own environment variable, and leaves the server out while it has none.
- **Blocked** and disabled servers are left out. Only an allowlist keeps people from adding a blocked one themselves.
- Publishing replaces all MCP servers in the policy, including any you wrote under **Advanced**, and keeps its other rules.

## Give everyone your organization's look and models

An organization's owners and admins set what people start with under **Appearance** in the dashboard. It reaches the web, desktop, and mobile apps of everyone who is signed in to the organization, within a few minutes.

1. Under **Custom themes**, select **New theme** and pick a few colors, or **Import VS Code theme** and choose a color theme's `.json` file. Import its light and dark files one after the other to get one theme with both.
2. Under **Default theme**, choose the theme, and whether it is **Suggested** or **Enforced**. Select **Save defaults**.

- **Suggested** changes everyone's theme once. People can choose another afterwards, and **Re-push default to team** applies yours again.
- **Enforced** keeps everyone on your theme. They can still choose light or dark, and they get their own theme back when you lift it or they leave.
- Custom CSS works in the web and desktop apps, and can't load files from elsewhere. The mobile apps use a theme's colors.

Under **Models**, list the models to show first and the ones to leave out of the model picker, and choose what new threads start with. Threads that already use a hidden model keep it. To forbid a provider, use a [policy](#manage-your-machines-with-a-policy).

## Share skills and prompts

Under **Skills** in the dashboard, an organization's owners and admins keep skills, prompts, and agent profiles for everyone, or for one team.

Every linked machine copies the enabled ones to `~/.cabricode/userdata/org-skills/<organization>/` within 5 minutes, each in its own folder with a `SKILL.md`, `PROMPT.md`, or `PROFILE.md`. `manifest.json` there lists them all.

- Agents don't load these files by themselves. Mention a file in your prompt, or link its folder to where your agent looks for skills, for example `~/.claude/skills`.
- A machine gets what is for the whole organization and for its owner's teams. An org-owned machine also gets what is for the teams it is shared with.
- Edit them in the dashboard only: the next change replaces what you edit on a machine.
- Don't put secrets in them. They are plain text on every machine that gets them.
- The model policy is a note for whoever uses the entry. CabriCode doesn't enforce it.
- Deleting a team deletes its skills. Unlinking a machine, or suspending the organization, removes the copy.

## Let your team launch sandboxes

A sandbox is a short-lived machine that a member starts when they need one, and that stops by itself. You choose what members can launch, and a small service of your own, the **provisioner**, creates and removes the machines. CabriCode never holds the keys to your servers or cloud account.

1. Set up a provisioner on a public `https://` address. Addresses in a private network are refused. What it has to do is [below](#write-a-provisioner).
2. In the dashboard, open **Sandboxes** and choose **Create template**. Give it the provisioner's address, a machine, and limits.
3. Copy the signing secret into the provisioner. It is shown only once. If you lose it, choose **Rotate secret**.

Members then find **Cloud sandboxes** in the web and desktop app under **Settings → Access**. They pick a template, start a sandbox, and see how it is doing. Viewers can't start one.

- A sandbox stops when nobody has chosen **Extend** for as long as the idle timeout, and at the latest at the end of its longest life. Work that wasn't pushed is lost. CabriCode can't see whether someone is working in it, so set a generous idle timeout.
- When someone is removed from the organization or banned, their sandboxes stop within a minute or so.
- Both limits count a person's or the organization's sandboxes from every template.
- With **Allowed repositories**, members can only start from repositories at or under those addresses.
- **Keep each person's files from one sandbox to the next** asks the provisioner to give each person a home that outlasts their sandboxes, logins included. It is on by default.
- **Give it the provider keys of whoever launches it** sends the AI provider keys that the person saved in their account to the provisioner. It is on by default. Turn it off for a provisioner that you don't trust with your team's keys.
- **Active instances** lists every sandbox of the organization. **Force stop** ends one that isn't yours.
- Starting a sandbox gives nobody access to it. To use it in CabriCode, link the machine like [any other](#6-link-your-machines), for example from its image, and share it under **Environments**.

### Write a provisioner

CabriCode sends `POST` requests with JSON to the template's address. Answer within 10 seconds, and do slow work afterwards. Redirects aren't followed.

**`create`** asks for a machine:

```json
{
  "action": "create",
  "instanceId": "0f8c…",
  "orgId": "org_…",
  "orgSlug": "acme",
  "templateSlug": "node-24",
  "requestedByUserId": "user_…",
  "label": "Fix the login",
  "repoUrl": "https://github.com/acme/web",
  "branch": "main",
  "config": {
    "image": "node:24",
    "cpuCores": 4,
    "idleTimeoutMinutes": 60,
    "maxLifetimeMinutes": 480,
    "persistentUserVolume": true,
    "injectRequesterCredentials": true
  },
  "providerEnv": { "ANTHROPIC_API_KEY": "sk-ant-…" },
  "callbackUrl": "https://cloud.example.com/v1/sandboxes/0f8c…/callback"
}
```

`repoUrl` and `branch` can be `null`, and `config` only has what the template sets.

- `config.persistentUserVolume` says whether to keep the person's home for their next sandbox. Treat it as `true` when it is missing. Key the volume by `orgId` and `requestedByUserId`, and never give it to anyone else.
- `providerEnv` holds the AI provider keys of the person who launches, by environment variable, for you to set in their machine alone. It is missing when they saved none, or when the template has `config.injectRequesterCredentials` set to `false`.

> **Warning:** `providerEnv` holds your team's API keys in plain text. Never log or store it, or the request's body, and never put it on a command line, in an answer, or in `errorMessage`. To receive no keys at all, turn off **Give it the provider keys of whoever launches it** in the template.

Answer `200` with your own name for the machine. Leave out `status`, or send `provisioning`, if it isn't up yet:

```json
{ "externalId": "vm-42", "status": "running", "environmentId": "optional" }
```

Any other status counts as a refusal. The member sees only that status, and your organization's owners and admins also see the start of your answer as the reason, unless the request had `providerEnv`. If no answer arrives, or CabriCode can't read it, it asks you to `stop` the machine in case it exists.

**`stop`** asks you to remove it: `{ "action": "stop", "instanceId", "externalId", "orgId", "templateSlug", "reason" }`. Answer any `2xx` once it is gone or sure to go, and `404` if you don't know it. `externalId` is `null` when CabriCode never got your answer to `create`, so find the machine by `instanceId` too. Without a confirmation, CabriCode asks again every minute for a day.

**To report back**, send `POST` to `callbackUrl` with the `instanceId` from `create` and `status` set to `running`, `stopped`, or `failed`. `externalId`, `environmentId`, and `errorMessage`, which the member sees, are optional. If `create` had `providerEnv`, CabriCode shows a fixed message instead of your `errorMessage`, so look in the provisioner's log. The answer is `204`, or `400` without the right `instanceId`. On `409` the sandbox has already ended, so remove the machine.

Requests are signed in both directions, and you should check each one before you trust it. `X-CabriCode-Timestamp` is the time in seconds. `X-CabriCode-Signature-256` is `sha256=` and the hex HMAC-SHA256 of that timestamp, a dot, and the unchanged body. The key is the whole secret, `sbxsec_` included.

```js
import { createHmac, timingSafeEqual } from "node:crypto";

const sign = (secret, timestamp, body) =>
  "sha256=" + createHmac("sha256", secret).update(`${timestamp}.${body}`).digest("hex");

// `body` is the request's text, before you parse it.
function isFromCabriCode(secret, headers, body) {
  const timestamp = headers["x-cabricode-timestamp"] ?? "";
  if (!(Math.abs(Date.now() / 1000 - Number(timestamp)) < 300)) return false;
  const expected = Buffer.from(sign(secret, timestamp, body));
  const given = Buffer.from(headers["x-cabricode-signature-256"] ?? "");
  return given.length === expected.length && timingSafeEqual(given, expected);
}

// `update` is, for example, `{ instanceId, status: "running" }`.
async function report(secret, callbackUrl, update) {
  const body = JSON.stringify(update);
  const timestamp = Math.floor(Date.now() / 1000);
  return fetch(callbackUrl, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "x-cabricode-timestamp": String(timestamp),
      "x-cabricode-signature-256": sign(secret, timestamp, body),
    },
    body,
  });
}
```

## Keep shared machines when people leave

A machine belongs to whoever linked it, and stops working in the organization when they leave. For a build server or another shared machine, open **Environments** in the dashboard, choose **Ownership**, and set it to **Org-owned**. When its owner leaves, it then goes to another owner of the organization, or to an admin if there is none, and everyone else keeps their access.

- You can also hand a machine to another owner or admin there. Nobody can take one for themselves.
- To pair devices with the machine or change its link, its new owner has to link it again from their own account.
- Update CabriCode on the machine first. Otherwise, whoever linked it can't connect with access that you give them later.

## See how your team uses its agents

**Analytics** in the dashboard shows active and dormant seats, turns, tokens, and estimated cost per day, model, and person. It is off until an owner or admin of the organization turns on **Enable privacy-preserving usage analytics** under **Organizations → Settings**.

- Linked machines then report counts per day and model, starting with the last 7 days. They never report prompts, code, file paths, or thread titles.
- Only agents that have [**Show in Usage**](./usage.md) turned on are counted, including sessions run outside CabriCode. Tell your team before you turn this on.
- All usage of a machine counts for its owner, also when someone else uses it through a grant.
- A machine can take an hour to notice that you turned it on. It reports every 15 minutes while it is connected.
- Costs are estimates at list prices, not what your provider bills you.

Under **Seat adoption** you can search for someone and open what they did in the audit log.

Turning it off stops new reports and keeps what is there. **Export CSV** and **Export JSON** download the period you see.

### Set budgets

Under **Analytics → Budgets & Alerts**, an owner or admin sets what the organization, a team, or a person may spend in a month, in dollars, tokens, or both. Budgets need usage analytics turned on.

- A budget never blocks work. With **Soft wall** on, the people it covers see a banner in the app once it is nearly used up, and again when it is used up. They can dismiss it.
- Everyone in the organization sees the banner of a budget for the whole organization, with its total. Nobody sees the spending of another team or person.
- Months start and end in UTC. A team counts what its current members used in the month.
- Each budget sends two alerts a month at most: `analytics.budget_warning` and `analytics.budget_exceeded`. Raising a limit doesn't send them again before the next month.

To get the alerts, [add a webhook](#send-audit-events-to-your-own-tools) and choose **Budget alerts** under its events. Slack and PagerDuty expect their own message format, so send the webhook to an automation that turns our JSON into theirs.

## Hand issues to agents

A dispatch rule gives an issue to an agent on one of your machines. Owners and admins set this up in the dashboard under **Issues**, in a scope's **Automation** tab.

1. On the machine, set `CABRICODE_ACCEPT_ISSUE_DISPATCH=true` in the environment CabriCode starts with, and restart it. Without it, the machine never takes work.
2. In CabriCode on that machine, open the project the agent should work in and connect it to the scope's issues.
3. In the dashboard, choose **Create rule**. Pick when it runs, the machine, and the prompt. Leave the provider and model empty to use the project's defaults.

The agent works in a new worktree, and its thread is linked to the issue. **Recent dispatches** shows what was handed over and why something failed. You can cancel work that no machine has taken yet; after that, stop the thread on the machine.

- For a machine that belongs to one person, only they and people with operate access can make or start a rule. To let everyone's rules use it, make it [org-owned](#keep-shared-machines-when-people-leave). **Enforce sandbox-only sharing** undoes that: then only whoever the machine belongs to can make and start a rule for it, and messages from Slack or a script start none.
- The issue's text becomes part of the prompt. Be careful with rules that run on every new issue if people you don't trust can file them.
- A rule starts at most 60 agents an hour, and one at a time on the same issue.

### File issues from Slack or a script

Under **ChatOps webhooks**, choose **Add webhook**. It can also run a dispatch rule on each issue it files.

**Slack:** create a Slack app, copy its **Signing Secret** from **Basic Information**, and enter it when you add the webhook. Then paste the webhook's address into the app as the Request URL of a slash command, or of **Event Subscriptions** with the `app_mention` event. The first line of a message becomes the title, and the rest the description.

**Generic HMAC:** copy the signing secret, which is shown only once. Sign the time, a dot, and the body:

```sh
body='{"title":"Disk almost full","labels":["ops"]}'
time=$(date +%s)
signature=$(printf '%s.%s' "$time" "$body" | openssl dgst -sha256 -hmac "$SECRET" | sed 's/^.* //')
curl "$ADDRESS" -H "Content-Type: application/json" -d "$body" \
  -H "X-CabriCode-Timestamp: $time" -H "X-CabriCode-Signature-256: sha256=$signature"
```

`body`, `labels`, and `externalUrl` are optional. Add `"dispatch": false` to only file the issue, or a `ruleId` to run another rule of the scope. Requests older than five minutes are refused, and a webhook takes 30 a minute.

## Send audit events to your own tools

An organization's owners and admins find these in the dashboard under **Integrations**. A superadmin can also set them up for the whole instance.

**A webhook** sends each event of the audit log to an address of yours, such as a SIEM, as JSON.

1. Choose **Add webhook**. The address has to be a public `https://` one: addresses in a private network are refused.
2. Copy the signing secret. It is shown only once.
3. Choose **Test**. **Deliveries** shows what your receiver answered.

Your receiver should check each request before it trusts it:

- `X-CabriCode-Signature-256` is `sha256=` and the hex HMAC-SHA256 of the `X-CabriCode-Timestamp` header, a dot, and the unchanged body. The key is the whole secret, `whsec_` included. Refuse a timestamp that is more than a few minutes old.
- `X-CabriCode-Delivery` stays the same when a delivery is repeated. Ignore one you already have.

A delivery that fails is tried five times in about 13 minutes. After that, choose **Replay** within 30 days.

**A compliance token** lets a tool read the audit log, environments, members, policies and skills, or usage, and change nothing:

```sh
curl -H "Authorization: Bearer $TOKEN" \
  "https://admin.example.com/v1/admin/audit-logs/export?format=csv&since=2026-12-01T00:00:00Z"
```

One export holds the newest 10,000 events. A token keeps working when the person who created it leaves, so revoke the ones you no longer need.

## Use your own reverse proxy

To use nginx, Traefik, or your own Caddy, remove `COMPOSE_PROFILES=caddy` from `.env`. The services then listen on this machine only, and your proxy connects them:

| Address                 | Path                                                                                    | Send to          |
| ----------------------- | --------------------------------------------------------------------------------------- | ---------------- |
| `cloud.example.com`     | `/api/*`, `/v1/*`, `/v2/*`, `/.well-known/oauth-*`, `/cabricode/issue/*`, and `/health` | `127.0.0.1:8080` |
| `cloud.example.com`     | everything else                                                                         | `127.0.0.1:8081` |
| `admin.example.com`     | `/api/auth/*` and `/v1/*`                                                               | `127.0.0.1:8080` |
| `admin.example.com`     | everything else                                                                         | `127.0.0.1:8082` |
| `*.tunnels.example.com` | everything                                                                              | `127.0.0.1:8080` |

Your proxy must:

- Serve all three over HTTPS, with a wildcard certificate for the tunnel domain.
- Keep the original `Host` header. The cloud finds the machine by it.
- Pass WebSocket upgrades, stream responses without buffering them, and keep idle connections open for at least a minute.
- Set `X-Forwarded-For`. If it can't, set `CABRICODE_TRUST_PROXY=false`; everyone then shares one sign-in rate limit.
- Send `Strict-Transport-Security` for the first two names.

[`deploy/Caddyfile`](https://github.com/ElCabrii/CabriCode/blob/main/deploy/Caddyfile) is a complete example. Change the ports with `CLOUD_PORT`, `WEB_PORT`, and `ADMIN_PORT`.

## Behind home NAT (Cloudflare Tunnel)

A [Cloudflare Tunnel](https://developers.cloudflare.com/cloudflare-one/networks/connectors/cloudflare-tunnel/) needs no public address and no open port, and Cloudflare provides the certificates. One domain on the Free plan is enough. Its free certificate covers `*.example.com` but not `*.tunnels.example.com`, so machines get names directly under your domain.

1. In Cloudflare, create a tunnel that is managed in the dashboard and copy its token.
2. In `.env`, set:

   ```bash
   CLOUD_DOMAIN=cloud.example.com
   CABRICODE_ADMIN_DOMAIN=admin.example.com
   TUNNEL_BASE_DOMAIN=example.com
   COMPOSE_PROFILES=cloudflared
   CLOUDFLARE_TUNNEL_TOKEN=<token>
   ```

   Keep `CABRICODE_TRUST_PROXY=true`, and leave `CADDY_DNS_TOKEN` empty.

3. Add these routes to the tunnel, in this order. The first match wins.

   | Hostname            | Path                                                                  | Service             |
   | ------------------- | --------------------------------------------------------------------- | ------------------- |
   | `cloud.example.com` | `^/(api\|v1\|v2\|cabricode/issue)/\|^/\.well-known/oauth-\|^/health$` | `http://cloud:8080` |
   | `cloud.example.com` |                                                                       | `http://web:8080`   |
   | `admin.example.com` | `^/(api/auth\|v1)/`                                                   | `http://cloud:8080` |
   | `admin.example.com` |                                                                       | `http://admin:8080` |
   | `*.example.com`     |                                                                       | `http://cloud:8080` |

4. In the DNS settings of the domain, check that `cloud`, `admin`, and `*` are proxied `CNAME` records to `<tunnel ID>.cfargotunnel.com`. Add any that is missing. Other names with a record of their own keep working.
5. Turn on **Always Use HTTPS** for the domain, then [start the services](#3-start-it).

Browsers treat your machines and the cloud as one site when they share a domain. The cloud's sign-in cookies are protected: they are never sent to a machine, and their `__Host-` prefix stops a page there from replacing them. Other apps you run under the same domain may not have that protection, so use a separate domain for `TUNNEL_BASE_DOMAIN` if you have one.

Cloudflare decrypts the traffic on its way through, including what your machines send.

## Backups

Back up two things together: the database and `deploy/.env`. One is of no use without the other.

```bash
docker compose exec -T postgres pg_dump -U cabricode -Fc cabricode > cabricode.dump
```

Your threads and code aren't in it. They stay on your machines, in `~/.cabricode`.

To restore, put `.env` back, then load the database before the cloud starts:

```bash
docker compose up -d --wait postgres
docker compose exec -T postgres pg_restore -U cabricode -d cabricode --clean --if-exists < cabricode.dump
docker compose up -d --build
```

**Don't replace `BETTER_AUTH_SECRET` in place.** Follow [Change the secrets](#change-the-secrets) instead. It encrypts the key that your linked machines trust, the client secrets of single sign-on, the secrets of authenticator apps, the keys that sign policies, and the signing secrets of webhooks and ChatOps webhooks. With another value, the cloud doesn't start until you put the old one back. If the old one is lost, you can't recover any of them: every machine has to be linked again, every client secret entered again in the dashboard, two-factor authentication reset for everyone who uses it, every policy's signing key rotated, with its new bootstrap file installed, every webhook added again, and every ChatOps webhook's secret replaced.

## Change the secrets

Do this on a schedule, when someone with access to the server leaves, or when a secret may have leaked. Nobody is signed out and no machine has to be linked again.

### Change `BETTER_AUTH_SECRET`

1. [Make a backup](#backups).
2. In `deploy/.env`, move the current value to `BETTER_AUTH_PREVIOUS_SECRETS`, and put a new one from `openssl rand -hex 32` in `BETTER_AUTH_SECRET`:

   ```bash
   BETTER_AUTH_SECRET=<the new value>
   BETTER_AUTH_PREVIOUS_SECRETS=<the old value>
   ```

3. Restart the cloud. Machines reconnect within seconds. From now on it encrypts with the new value, and still reads what the old one encrypted.

   ```bash
   docker compose up -d
   ```

4. Encrypt what is stored with the new value:

   ```bash
   docker compose run --rm --no-deps cloud reencrypt-secrets
   ```

   It prints how many entries of each table it changed, and never a secret. Either all of them change or none does, and you can run it again.

5. Wait 7 days, so that everyone who is signed in gets a session signed with the new value. Then remove `BETTER_AUTH_PREVIOUS_SECRETS` and run `docker compose up -d` again. If you do this earlier, some people have to sign in again.

Keep the old value with the backups you made before step 4: they can't be read without it.

If the old value leaked, don't wait in step 5, and rotate the mint key too. Whoever has the value and a copy of the database can read everything it encrypted, so also replace the client secrets of single sign-on, have everyone set up two-factor authentication again, rotate the signing keys under **Policies**, replace the secrets of your ChatOps webhooks, and add your webhooks again.

### Rotate the mint key

The cloud signs what it asks of your machines with its mint key. A superadmin can replace it at any time:

1. In the dashboard, open **Integrations → Mint keys** and choose **Rotate mint key**. Machines now trust both keys. The cloud starts to sign with the new one after two minutes.
2. After those two minutes, choose **Revoke** next to the key marked **Retiring**. Connected machines stop trusting it within a day, and offline ones after they are back.

If the key leaked, revoke it right after you rotate. Machines can then refuse connections for up to two minutes.

## Upgrade

Make a backup, then:

```bash
git pull
docker compose up -d --build
```

The database is updated before the new version starts. Machines and apps reconnect by themselves. To go back to an older version, restore the backup you made with it.

## If something doesn't work

- **A service isn't healthy**: `docker compose logs cloud`, or the name of the service.
- **No certificate**: `docker compose logs caddy`. Check that the names point to this server, that ports 80 and 443 are open, and that the DNS token may edit the tunnel domain.
- **Cloudflare Tunnel doesn't connect**: `docker compose logs cloudflared`. If it asks for the ID or name of the tunnel, `CLOUDFLARE_TUNNEL_TOKEN` is empty.
- **A machine doesn't connect**: see [CabriCode Cloud troubleshooting](./t3-connect-troubleshooting.md).
- **Someone's laptop was stolen**: choose **Revoke sessions** for them in **Users**.
- **An organization has to stop for a while**: a superadmin can **Suspend** it in **Organizations**. Its members lose access, and its machines wait and reconnect once it is unsuspended.
