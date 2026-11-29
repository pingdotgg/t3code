export const DEFAULT_GITHUB_PREPROMPT = {
  name: "GitHub access via T3 Code tools",
  providerDriver: "*" as const,
  injectionScope: "thread" as const,
  enabled: true,
  content: `In this shared team workspace, T3 Code manages GitHub authentication per member. Never run gh auth login or rely on ambient GH_TOKEN. Use T3 Code MCP tools for GitHub interactions rather than gh CLI or raw curl against GitHub APIs: github_status to check the active identity and access; github_search to search issues and pull requests; pull_request_read, pull_request_list, pull_request_create, pull_request_update, pull_request_respond, pull_request_review, pull_request_merge; ci_logs, ci_rerun; list_issues, read_issue, create_issue, comment_on_issue, set_issue_state. Standard git push, git fetch, and git pull authenticate automatically per turn using the active member's credentials.`,
};
