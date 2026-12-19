# Local model catalog names

ACP and Pi providers can read display names from an OpenAI-compatible model catalog.
Configure the catalog URL in the provider settings.
Use the complete URL of the models endpoint, such as `http://localhost:11434/v1/models`.
The catalog can run on the same computer, a LAN server, or behind an authenticated proxy or SSH tunnel.
T3 makes these requests on the server, so desktop, web, and mobile clients share the same names.

The catalog changes display names only.
It does not add selectable models, change routing IDs, alter capabilities, or select fallback providers.
Existing chats retain their model IDs.
A backend that reports current names through its agent protocol needs no catalog override.
The optional override supports agents that keep old route aliases or report stale names.

The provider settings include `modelCatalogUrl`, `modelCatalogApiKeyEnv`, and `modelCatalogAliases`.
The URL is empty by default, which disables catalog requests.
The environment field names a bearer-token variable in the server or provider environment.
It contains no token itself, and T3 reads no credential files for this request.
If a configured token is absent, T3 sends no unauthenticated request.

Use the alias record in provider configuration when an agent ID differs from a catalog ID.
For example, this configuration keeps the existing agent route while resolving its current display name:

```json
{
  "modelCatalogUrl": "https://models.example.test/v1/models",
  "modelCatalogApiKeyEnv": "LOCAL_MODEL_TOKEN",
  "modelCatalogAliases": {
    "harness/stable-route": "backend-route"
  }
}
```

The alias record is available through provider configuration, not the basic form.
T3 first uses the configured alias, then matches the catalog ID or an advertised alias.
It accepts ordinary `data[].id` records and optional `name` and `aliases` fields.
It also understands llama-swap aliases in `meta.llamaswap.aliases`.
If the catalog reports no name, T3 displays its current ID.
An ambiguous match leaves the existing name unchanged.

T3 refreshes labels every 30 seconds when provider background checks are allowed.
A user refresh also reloads the catalog.
Requests use GET without conversation content and have a two-second timeout and a 256 KiB response limit.
T3 refuses redirects and URLs with embedded credentials, query strings, or fragments.
A failed lookup preserves the configured models and names without contacting another endpoint.
Names describe what the backend advertises and do not prove which weights it loads.

For managed private installations, lock these provider fields in the administrator policy.
Keep the catalog endpoint within the installation's network policy.
Treat endpoint, authentication, alias, and model permission changes as policy changes that require a new session.
Catalog entries never grant an agent extra permissions.
OS accounts, SSH commands, paths, ports, and model versions remain deployment configuration.

If the backend keeps both its name and ID unchanged, T3 cannot infer a new version from the weights.
Update the backend catalog to advertise that change.
