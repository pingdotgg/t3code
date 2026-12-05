# Andrew Code on iPhone

Andrew Code is this fork's iPhone app: the T3 Code mobile app, signed by Authentic Intelligence and shipped through TestFlight. This fork owns how it is built, in [`scripts/andrew-code-testflight.ts`](../../scripts/andrew-code-testflight.ts) and the generic knobs in `apps/mobile/app.config.ts`. The fork holds no Apple credentials. `Authentic-Intelligence/megpt-mono` holds them in its `production` environment and runs the script from its `andrew-code-testflight.yml` workflow.

## Identity

|                       |                                                                                                                      |
| --------------------- | -------------------------------------------------------------------------------------------------------------------- |
| Apple team            | `RZY3NS8FM2`                                                                                                         |
| Bundle ID             | `ai.makenewfriends.t3code`                                                                                           |
| Name                  | Andrew Code                                                                                                          |
| App Store Connect app | `6829924675`                                                                                                         |
| Version               | The runner passes the next TestFlight version. By hand, the larger of the app version in `app.config.ts` and `2.4.1` |
| Build number          | Epoch seconds, so it is unique and above every earlier build                                                         |

These live in the script and are not secret.

## The keychain group must stay

The app keeps saved environments and the T3 Connect session in the keychain access group `$(AppIdentifierPrefix)com.t3tools.t3code`, which `app.config.ts` sets for every build whatever its bundle ID. A build signed without that entitlement reads a different keychain slot, finds nothing, and signs the user out. The earlier pipeline deleted the entitlement after prebuild, and TestFlight 2.4.1 lost everything the build before it had saved.

The script checks the group before it uploads: in the resolved Expo config, in the archived app's signed entitlements, and in the exported IPA. A missing group fails the run. Do not remove the group to fix a signing error. Builds that had no group saved their data elsewhere, so expect one more sign-in the first time the group returns.

## T3 Connect needs public values in the build

Settings shows T3 Connect only when the Clerk publishable key, the Clerk JWT template and the relay URL are baked into the app. The script takes them from [`.env.example`](../../.env.example), which commits the production values, and fails before archiving if any is empty. An environment variable of the same name overrides the file.

## Shipping

megpt-mono builds the fork's `main` and uploads it. It runs daily after [`sync-upstream.yml`](../../.github/workflows/sync-upstream.yml) merges pingdotgg/t3code, and only when a commit of the last 24 hours touched what the app consumes. To ship now:

```sh
gh workflow run andrew-code-testflight.yml -R Authentic-Intelligence/megpt-mono -f ref=main
```

The runner needs an App Store Connect API key (App Manager) in the `ASC_*` secrets, and an Apple Development certificate as a `.p12`, so Xcode does not mint a new certificate each run. That certificate expires yearly: rotate it in megpt-mono's `production` environment secrets before it does.

To build on a Mac by hand, install the dependencies, put an App Store Connect key at `~/.appstoreconnect/private_keys/AuthKey_<id>.p8`, and run `ASC_KEY_ID=<id> ASC_ISSUER_ID=<issuer> node scripts/andrew-code-testflight.ts` (add `--no-upload` to stop before TestFlight).

## Connecting the phone to your machines

Install the build from TestFlight and sign in to the same T3 Connect account your machines use. Email code sign-in works. Apple sign-in and passkeys do not on this team's build, because they need T3's team. Machines linked to that account then appear in the app.
