# macOS Self-Signed Code Signing Certificate (Nightly Only)

This directory holds the fork's public macOS code-signing certificate (`fork-macos-codesign.cer`) used by `.github/workflows/fork-release.yml` for **Nightly** builds:

- Signs `T3 Code (Nightly).app` (DMG + ZIP + `nightly-mac.yml`) with a fixed certificate identity so the Designated Requirement stays identical across upgrades and macOS preserves TCC privacy permissions and Keychain ACLs.
- Signs the standalone macOS CLI archive (`t3-*-darwin-arm64.tar.gz`) with the same certificate.
- **Stable releases do not use this path**: stable macOS builds keep ad-hoc signing without in-app automatic updates (`T3CODE_DESKTOP_DISABLE_UPDATE_FEED=true`).

If `fork-macos-codesign.cer` or the signing secrets are missing, Nightly releases automatically fall back to ad-hoc DMG-only builds without enabling macOS in-app updates.

## 1. Generate a 10-year self-signed code-signing certificate

Keep the private key and `.p12` outside the repository (for example in `~/.t3/secrets/macos-codesign/`). Commit only the public DER certificate `apps/desktop/certs/fork-macos-codesign.cer`.

```bash
mkdir -p ~/.t3/secrets/macos-codesign apps/desktop/certs
chmod 700 ~/.t3/secrets/macos-codesign

openssl req -x509 -newkey rsa:2048 -nodes -sha256 -days 3650 \
  -subj "/CN=T3 Code Fork Nightly" \
  -addext "basicConstraints=critical,CA:FALSE" \
  -addext "keyUsage=critical,digitalSignature" \
  -addext "extendedKeyUsage=critical,codeSigning" \
  -keyout ~/.t3/secrets/macos-codesign/fork-macos-codesign.key \
  -out ~/.t3/secrets/macos-codesign/fork-macos-codesign.pem

openssl x509 \
  -in ~/.t3/secrets/macos-codesign/fork-macos-codesign.pem \
  -outform DER \
  -out apps/desktop/certs/fork-macos-codesign.cer
```

Export a PKCS#12 bundle (`.p12`) for GitHub Actions. OpenSSL 3 requires `-legacy` so macOS `security import` can read the PKCS#12 encryption algorithm (omit `-legacy` only on LibreSSL / OpenSSL 1.1):

```bash
read -rsp "Enter PKCS#12 export password: " P12_PASSWORD && echo
openssl pkcs12 -legacy -export \
  -inkey ~/.t3/secrets/macos-codesign/fork-macos-codesign.key \
  -in ~/.t3/secrets/macos-codesign/fork-macos-codesign.pem \
  -out ~/.t3/secrets/macos-codesign/fork-macos-codesign.p12 \
  -passout env:P12_PASSWORD
```

## 2. Configure GitHub repository secrets

Store the base64-encoded `.p12` and its password in the repository secrets:

```bash
base64 < ~/.t3/secrets/macos-codesign/fork-macos-codesign.p12 | tr -d '\n' \
  | gh secret set MACOS_SELF_SIGNED_P12_BASE64

printf '%s' "$P12_PASSWORD" \
  | gh secret set MACOS_SELF_SIGNED_P12_PASSWORD

unset P12_PASSWORD
```

Then commit and push `apps/desktop/certs/fork-macos-codesign.cer`.

## 3. Trust the public certificate once on each Mac

Run this once on every Mac where you want TCC permissions and Keychain access to persist across Nightly updates. Scoping with `-p codeSign` trusts the certificate only for macOS code signing (never for TLS/SSL):

```bash
sudo security add-trusted-cert -d -r trustRoot -p codeSign \
  -k /Library/Keychains/System.keychain \
  apps/desktop/certs/fork-macos-codesign.cer
```

To verify the certificate SHA-256 fingerprint before trusting it:

```bash
openssl x509 -inform DER -in apps/desktop/certs/fork-macos-codesign.cer -noout -fingerprint -sha256
```

To revoke trust later:

```bash
sudo security remove-trusted-cert -d apps/desktop/certs/fork-macos-codesign.cer
```

## 4. First upgrade onto the self-signed Nightly build

Switching from an older ad-hoc build to the first self-signed Nightly build must be done manually once (via the Nightly DMG) and requires one final TCC/Keychain approval. Every subsequent Nightly release updates in place inside the app without losing permissions or triggering Keychain prompts.
