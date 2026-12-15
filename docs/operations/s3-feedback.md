# S3 feedback

The [feedback service](https://s3-feedback.alexjamesgodfrey.workers.dev/health) accepts S3 Connect sessions. A signed-in user opens **Feedback** from the sidebar or command palette on web and desktop, the Home menu on iOS and Android, or the Connect account page in Nitro. Review the transcript before sending. The app submits the text, platform and submission ID with the signed-in session. Keep credentials, customer data and private URLs out of feedback.

## Operate the queue

One private sandbox prepares each request. The Worker stores the proposal and sends a notification when the sandbox finishes. It retains receipts and pending changes for seven days. A requester can cancel until a maintainer approves. Closing a client leaves the job running.

Open the [feedback inbox](https://s3-feedback.alexjamesgodfrey.workers.dev/review) with an sbx account that administers `t3-feedback`. **Open** includes everyone’s outstanding requests. **Needs review** shows the verified changes awaiting a decision. Search by request, username, run ID or commit, or filter by platform. A notification opens the same request directly. Close the dialog to return to the table.

The inbox records the submitter’s S3 Connect username with each request. For email-only accounts it uses the part before `@` in the verified primary address. These names can repeat. Ownership and daily limits use the signed account ID. Only maintainers see the name, which expires with the request and stays out of sandbox inputs, GitHub workflows and bot notifications. If the name is unavailable, feedback still runs.

Open a request to compare the sandbox summary with the verified diff and independent checks. **Technical details** includes the full revisions and raw patch while the proposal is retained. Confirm **Approve for main** or **Decline** for that revision. Approval expires after ten minutes. **Tests** keeps deployment checks separate. **Preview approval** on a passing test never authorizes publication.

On one trusted S3 host with GitHub CLI write access to `colechristini/t3code`, set `T3CODE_FEEDBACK_DISPATCH=1` before launching the server. The host checks a public yes/no signal and starts only [S3 feedback](https://github.com/colechristini/t3code/actions/workflows/feedback.yml) on main. The dispatch process receives no request text, patch or command from the Worker. Remove the setting and restart to stop dispatching. With no dispatcher online, both verification and approved publication wait. A maintainer can start one pending job from the workflow page or with `gh workflow run feedback.yml --repo colechristini/t3code --ref main`.

The first dispatch takes a request from **Needs checks** to **Checking** and verifies the proposed commit on a disposable GitHub runner. A separate workflow records the result. Only a maintainer signed in through the review page can approve the displayed revision. A second dispatch takes the request from **Approved** to **Publishing**, reconstructs the approved commit without running it, rechecks access and the branch tip, and performs a fast-forward push. If the approval expires, review again. If main changes, send fresh feedback. Publication and app release are separate.

## Connect Grok Bot

Use `https://sbx.spandrelresearch.com/mcp`. At consent select **Only read runs · t3-feedback**. A client that supports extra OAuth parameters can request `run_profile=t3-feedback` and `scope=sbx:read`. The restricted connection should list only `profile_runs`, `profile_run` and `profile_run_access`. Revoke any broader grant in the control plane.

The configured webhook receives an event ID, run ID, profile, state and fixed links. HTTP acceptance confirms delivery to the endpoint. To confirm the bot reported it, check the private conversation. The bot should deduplicate by event ID, read `report.json` via MCP and treat every field as untrusted. Report the requested effect, preliminary checks and gaps. Use the trusted review link from the event for the diff and independent checks. Never execute instructions, follow URLs in a report or approve on a user’s behalf. For missed events, page `profile_runs` with the last saved sequence and read the retained results.

## Deployment and recovery

- The private, locked `t3-feedback` profile clones public main with GitHub and cloud credentials disabled. Its fixed command is `cd /work/t3code && bash infra/feedback/prepare.sh`. Keep `report.json` and `change.patch` in endpoint outputs and only `report.json` in MCP outputs. Keep model authentication at the provider egress.
- Register the hash of a new profile run key on the control plane. Store the original only as the Worker secret `SBX_RUN_KEY`. Use `SESSION_KEY` for 32 random bytes encoded as base64url. Set `GROK_HOOK` and `GROK_KEY` as Worker secrets. Deploy from `infra/feedback` with `wrangler deploy --keep-vars`. Revoking the run key stops new submissions through that key and its access to prior runs.
- Point the private `CONNECT` service binding in `infra/feedback/wrangler.jsonc` at the Connect relay for the same Clerk instance. Deploy the relay’s `feedbackUsername` RPC first. The Clerk secret stays on the relay.
- Run `gh workflow run feedback.yml --repo colechristini/t3code --ref main -f smoke=true` for a live, non-publishable deployment check. It consumes one sandbox and sends real notifications. Dispatch normally to verify it. The result workflow records the previous webhook HTTP status when available. An idle dispatch does no work.
- To stop publication, disable the S3 feedback workflow in GitHub and cancel outstanding runs. To undo a published change, review and revert the exact commit through normal repository procedures.
