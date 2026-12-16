# Local diagnostics

Keep telemetry independent of the network. The server and desktop write local traces and logs, and the mobile clients keep startup crash history locally. The legacy browser trace endpoint records incoming spans on the environment host for older clients. It has no forwarding path.

Existing settings and older clients can still use the compatibility fields for analytics and OTLP. They must report exports as disabled and never create a network exporter.
