Test-only TLS material for `managed/notices.rs` tests: a CA and a server certificate for
`127.0.0.1`, valid until 2126, so a NATS-over-WebSocket stand-in can serve real `wss://`.
The server key (`server.key.der`, raw PKCS#8 DER) is a throwaway loopback-only key, public on
purpose; it protects nothing. The CA key was discarded.
