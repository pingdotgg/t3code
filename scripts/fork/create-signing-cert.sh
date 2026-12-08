#!/usr/bin/env bash
# Creates the one self-signed code-signing certificate that every fork release build uses.
# Usage: scripts/fork/create-signing-cert.sh <output-dir>
set -euo pipefail

CN="T3 Code Fork Self-Signed"
P12_NAME="t3code-fork-signing.p12"
CER_NAME="t3code-fork-signing.cer.pem"
KEY_NAME="t3code-fork-signing.key.pem"
LINK_NAME="csc_link.base64"
PASSWORD_NAME="csc_key_password.txt"

if [[ "$(uname -s)" != "Darwin" ]]; then
  echo "This script needs the macOS 'security' tool and only runs on macOS." >&2
  exit 1
fi

if [[ $# -ne 1 ]]; then
  echo "Usage: $0 <output-dir>" >&2
  exit 1
fi

out_dir="$1"
existing_parent="$out_dir"
while [[ ! -d "$existing_parent" ]]; do
  existing_parent="$(dirname "$existing_parent")"
done

if git -C "$existing_parent" rev-parse --is-inside-work-tree >/dev/null 2>&1; then
  echo "Refusing to write into a git work tree ($out_dir): the private key must never end up in a repo." >&2
  exit 1
fi

(umask 077 && mkdir -p "$out_dir")
out_dir="$(cd "$out_dir" && pwd -P)"

for name in "$P12_NAME" "$CER_NAME" "$LINK_NAME" "$PASSWORD_NAME" "$KEY_NAME"; do
  if [[ -e "$out_dir/$name" ]]; then
    echo "Refusing to replace $out_dir/$name. A new certificate breaks in-app updates for every installed fork build; keep and reuse the existing one." >&2
    exit 1
  fi
done

chmod 700 "$out_dir"
umask 077

work_dir="$(mktemp -d)"
keychain="$work_dir/check.keychain-db"
cleanup() {
  security delete-keychain "$keychain" >/dev/null 2>&1 || true
  rm -rf "$work_dir"
}
trap cleanup EXIT

keychains_before="$(security list-keychains -d user)"

key_file="$out_dir/$KEY_NAME"
cer_file="$out_dir/$CER_NAME"
p12_file="$out_dir/$P12_NAME"

cat >"$work_dir/openssl.cnf" <<CNF
[req]
distinguished_name = dn
prompt = no
x509_extensions = ext

[dn]
CN = $CN

[ext]
basicConstraints = critical,CA:FALSE
keyUsage = critical,digitalSignature
extendedKeyUsage = critical,codeSigning
subjectKeyIdentifier = hash
CNF

openssl req -x509 -newkey rsa:2048 -nodes -sha256 -days 3650 \
  -config "$work_dir/openssl.cnf" -keyout "$key_file" -out "$cer_file" 2>/dev/null

if [[ -n "${CSC_KEY_PASSWORD:-}" ]]; then
  password="$CSC_KEY_PASSWORD"
else
  password="$(openssl rand -hex 24)"
  printf '%s' "$password" >"$out_dir/$PASSWORD_NAME"
fi

legacy_flag=()
if grep -q '^OpenSSL [3-9]' <<<"$(openssl version)"; then
  legacy_flag=(-legacy)
fi

# The password goes through the environment so it never shows up in the process list.
# The guarded expansion keeps macOS bash 3.2 from treating an empty array as unbound under set -u.
P12_PASSWORD="$password" openssl pkcs12 -export ${legacy_flag[@]+"${legacy_flag[@]}"} \
  -inkey "$key_file" -in "$cer_file" -name "$CN" \
  -passout env:P12_PASSWORD -out "$p12_file"
rm -f "$key_file"

base64 <"$p12_file" | tr -d '\n' >"$out_dir/$LINK_NAME"
chmod 600 "$p12_file" "$cer_file" "$out_dir/$LINK_NAME"
[[ -f "$out_dir/$PASSWORD_NAME" ]] && chmod 600 "$out_dir/$PASSWORD_NAME"

keychain_password="$(openssl rand -hex 16)"
security create-keychain -p "$keychain_password" "$keychain"
security import "$p12_file" -k "$keychain" -P "$password" -T /usr/bin/codesign >/dev/null

identities="$(security find-identity -p codesigning "$keychain")"
if ! grep -q "$CN" <<<"$identities"; then
  echo "Self-check failed: '$CN' is not listed as a code-signing identity." >&2
  exit 1
fi
if grep -q "CSSMERR_TP_NOT_TRUSTED" <<<"$(grep "$CN" <<<"$identities")"; then
  echo "Self-check: identity found, macOS reports CSSMERR_TP_NOT_TRUSTED (expected until the certificate is trusted)."
else
  echo "Self-check: identity found and macOS reports it as valid."
fi

security delete-keychain "$keychain"
if [[ "$(security list-keychains -d user)" != "$keychains_before" ]]; then
  echo "Self-check failed: the user keychain search list changed." >&2
  exit 1
fi

fingerprint="$(openssl x509 -in "$cer_file" -noout -fingerprint -sha1 | cut -d= -f2)"

echo
echo "Output directory: $out_dir"
echo "  $P12_NAME"
echo "  $CER_NAME"
echo "  $LINK_NAME"
[[ -f "$out_dir/$PASSWORD_NAME" ]] && echo "  $PASSWORD_NAME"
echo "Common name: $CN"
echo "SHA-1 fingerprint: $fingerprint"
echo
echo "Add the secrets with:"
echo "  gh secret set CSC_LINK --repo MichaelCWarren/t3code --env fork-release < $out_dir/$LINK_NAME"
if [[ -f "$out_dir/$PASSWORD_NAME" ]]; then
  echo "  gh secret set CSC_KEY_PASSWORD --repo MichaelCWarren/t3code --env fork-release < $out_dir/$PASSWORD_NAME"
else
  echo "  gh secret set CSC_KEY_PASSWORD --repo MichaelCWarren/t3code --env fork-release   # paste the CSC_KEY_PASSWORD you exported"
fi
echo
echo "Keep this certificate and reuse it for every release; a new one breaks in-app updates."
