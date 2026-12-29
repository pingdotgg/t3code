#!/usr/bin/env bash
# A throwaway CA and a localhost leaf it signs, for the HTTPS feed the managed policy requires.
#   make-certs.sh <out-dir>   -> ca.pem ca.key leaf.pem leaf.key ca.cer (DER, for Windows)
set -euo pipefail
out=${1:?usage: make-certs.sh <out-dir>}
mkdir -p "$out"
cd "$out"
# Git Bash on Windows would turn "/CN=..." into a path.
export MSYS_NO_PATHCONV=1

cat >ca.cnf <<'EOF'
[req]
distinguished_name = dn
x509_extensions = ext
prompt = no
[dn]
CN = Desktop update path CI root
[ext]
basicConstraints = critical, CA:TRUE
keyUsage = critical, keyCertSign, cRLSign
subjectKeyIdentifier = hash
EOF

cat >leaf.ext <<'EOF'
basicConstraints = critical, CA:FALSE
keyUsage = critical, digitalSignature, keyEncipherment
extendedKeyUsage = serverAuth
subjectAltName = DNS:localhost, IP:127.0.0.1, IP:::1
authorityKeyIdentifier = keyid
subjectKeyIdentifier = hash
EOF

openssl req -x509 -new -newkey rsa:2048 -nodes -keyout ca.key -out ca.pem -days 7 -config ca.cnf
openssl req -new -newkey rsa:2048 -nodes -keyout leaf.key -out leaf.csr -subj "/CN=localhost"
openssl x509 -req -in leaf.csr -CA ca.pem -CAkey ca.key -CAcreateserial -out leaf.pem -days 7 \
  -sha256 -extfile leaf.ext
openssl x509 -in ca.pem -outform der -out ca.cer
openssl x509 -in leaf.pem -noout -subject -ext subjectAltName 2>/dev/null ||
  openssl x509 -in leaf.pem -noout -subject
