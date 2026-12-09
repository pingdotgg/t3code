#!/usr/bin/env bash
# One-time setup: creates the self-signed certificate that signs every J4 Code macOS release and
# stores it as repository secrets. Keep the generated .p12 and password somewhere safe: installs
# only accept updates signed with this exact certificate, so a new one strands every Mac install.
#
# Usage: fork/create-macos-signing-cert.sh <output-dir> [owner/repo]
set -euo pipefail

out="$1"
repo="${2:-DIGIMONDO-GmbH/j4code}"
mkdir -p "$out"
if [[ -e "$out/j4-macos-signing.p12" ]]; then
  echo "$out/j4-macos-signing.p12 already exists; refusing to replace the signing certificate." >&2
  exit 1
fi

work="$(mktemp -d)"
trap 'rm -rf "$work"' EXIT
cat > "$work/cert.cnf" <<'EOF'
[req]
distinguished_name = dn
x509_extensions = ext
prompt = no
[dn]
CN = J4 Code Release Signing
[ext]
basicConstraints = critical, CA:false
keyUsage = critical, digitalSignature
extendedKeyUsage = critical, codeSigning
EOF
openssl req -x509 -newkey rsa:3072 -nodes -days 36500 -config "$work/cert.cnf" \
  -keyout "$work/key.pem" -out "$work/cert.pem"
password="$(openssl rand -base64 24)"
# -legacy keeps the .p12 readable by macOS `security import`.
openssl pkcs12 -export -legacy -inkey "$work/key.pem" -in "$work/cert.pem" \
  -out "$out/j4-macos-signing.p12" -passout "pass:$password"
printf '%s\n' "$password" > "$out/j4-macos-signing.password"
chmod 600 "$out/j4-macos-signing.p12" "$out/j4-macos-signing.password"

base64 < "$out/j4-macos-signing.p12" | gh secret set J4_MACOS_CERT_P12 --repo "$repo"
printf '%s' "$password" | gh secret set J4_MACOS_CERT_PASSWORD --repo "$repo"
echo "Saved $out/j4-macos-signing.p12 and its password, and set both secrets on $repo. Back them up."
