-- Exports what moves from the Worker relay's Postgres, as one JSON object for
-- migrate-from-worker.ts. Run it with unaligned, tuples-only output so the JSON
-- comes out as is:
--   psql "$DATABASE_URL" -At -f migrate-from-worker.sql > worker-export.json
-- Users Clerk deleted stay behind, even while the Worker was still deleting them.
SELECT json_build_object(
  'links', (
    SELECT coalesce(json_agg(l), '[]')
    FROM (
      SELECT user_id, environment_public_key, managed_tunnels_enabled
      FROM relay_environment_links
      WHERE revoked_at IS NULL
        AND user_id NOT IN (SELECT user_id FROM relay_account_deletions)
    ) l
  ),
  'phones', (
    SELECT coalesce(json_agg(p), '[]')
    FROM (
      SELECT user_id, device_id, platform, push_token, bundle_id, aps_environment, label,
        app_version, ios_major_version, preferences_json
      FROM relay_mobile_devices
      WHERE user_id NOT IN (SELECT user_id FROM relay_account_deletions)
    ) p
  ),
  'tunnel_limits', (
    SELECT coalesce(json_agg(t), '[]')
    FROM (
      SELECT user_id, max_tunnels
      FROM relay_managed_tunnel_limits
      WHERE user_id NOT IN (SELECT user_id FROM relay_account_deletions)
    ) t
  ),
  'tunnels', (
    SELECT coalesce(json_agg(a), '[]')
    FROM (
      SELECT tunnel_id, dns_record_id, tunnel_name, hostname
      FROM relay_managed_endpoint_allocations
    ) a
  )
);
