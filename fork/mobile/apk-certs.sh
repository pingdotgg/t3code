#!/usr/bin/env bash
# The SHA-256 digest of each certificate `apksigner verify --print-certs` names on stdin, once each: older build-tools
# print "Signer #1 certificate SHA-256 digest: …", build-tools 37 a line per scheme, "V3.0 Signer: certificate …".
# usage: apksigner verify --print-certs <apk> | fork/mobile/apk-certs.sh
set -euo pipefail
sed -nE 's/^(Signer #[0-9]+|V[0-9.]+ Signer:) certificate SHA-256 digest: ([0-9a-f]{64})$/\2/p' | sort -u
