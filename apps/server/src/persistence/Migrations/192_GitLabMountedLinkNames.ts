import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

const GITLAB_PAGE =
  /^https?:\/\/[^/]+\/(.+?)\/-\/(?:merge_requests|issues(?:\/incident)?|work_items)\/\d+/iu;

/**
 * The web name of a link saved as `gitlab/team/app` whose page is below `/gitlab/gitlab/team/app`.
 * Names are read as web names now, where the saved one means `team/app`. Null for any other link.
 */
function mountedName(name: string, url: string): string | null {
  const page = GITLAB_PAGE.exec(url)?.[1];
  if (page === undefined || !page.toLowerCase().endsWith(`/${name.toLowerCase()}`)) return null;
  const mount = page.slice(0, -name.length);
  return name.toLowerCase().startsWith(mount.toLowerCase()) &&
    name.slice(mount.length).includes("/")
    ? `${mount.toLowerCase()}${name}`
    : null;
}

// An SSH remote does not contain the path its GitLab is mounted below, so links were saved by the
// API's name. Each sync saved GitLab's own address beside it, which still tells the project.
export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const links = yield* sql<{
    readonly thread_id: string;
    readonly path: string;
    readonly name: string;
    readonly url: string;
  }>`
    WITH threads AS MATERIALIZED (
      SELECT thread_id, payload_json FROM orchestration_v2_projection_threads
      WHERE instr(payload_json, '/-/') > 0 AND json_valid(payload_json)
    ), links AS (
      SELECT thread_id, link.fullkey || '.repository' AS path,
        json_extract(link.value, '$.repository') AS name, json_extract(link.value, '$.url') AS url
      FROM threads, json_each(payload_json, '$.pullRequests') AS link
      UNION ALL
      SELECT thread_id, link.fullkey || '.scope',
        json_extract(link.value, '$.scope'), json_extract(link.value, '$.url')
      FROM threads, json_each(payload_json, '$.issues') AS link
      WHERE json_extract(link.value, '$.tracker') = 'gitlab'
      UNION ALL
      SELECT thread_id, '$.' || field.value || '.repository',
        json_extract(payload_json, '$.' || field.value || '.repository'),
        json_extract(payload_json, '$.' || field.value || '.url')
      FROM threads, json_each('["branchPullRequest","linkedPullRequest"]') AS field
    )
    SELECT * FROM links WHERE typeof(name) = 'text' AND typeof(url) = 'text'
  `;
  let isRepaired = false;
  for (const { thread_id: threadId, path, name, url } of links) {
    const webName = mountedName(name, url);
    if (webName === null) continue;
    isRepaired = true;
    yield* sql`
      UPDATE orchestration_v2_projection_threads
      SET payload_json = json_set(payload_json, ${path}, ${webName})
      WHERE thread_id = ${threadId}
    `;
  }
  // Clients keep threads and ask only for later events. Forgetting the past runs they name makes
  // the server answer with a snapshot, so no client acts on a name it saved before.
  if (isRepaired) {
    yield* sql`
      DELETE FROM orchestration_v2_projection_metadata WHERE projection_name LIKE 'event-log-run:%'
    `;
  }
});
