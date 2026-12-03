#!/bin/bash
# The release runner's job-completed hook (ACTIONS_RUNNER_HOOK_JOB_COMPLETED in the runner's .env): after every job, however
# it ended, the signing keychain is locked; a keychain that doesn't lock fails the job.
KC="$HOME/Library/Keychains/invincible-signing.keychain-db"
[ -f "$KC" ] || exit 0
/usr/bin/security lock-keychain "$KC" || { echo "release runner: the signing keychain didn't lock" >&2; exit 1; }
