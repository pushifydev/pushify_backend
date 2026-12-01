# MCP server

Pushify exposes a [Model Context Protocol](https://modelcontextprotocol.io) server so an AI agent
(Claude Code, Claude Desktop, Cursor, …) can look at your projects, deployments, deploy logs and
servers, and — only with a key that has `deployments:write` — start a deploy and follow it. It
cannot cancel, roll back, change or delete anything.

- **Endpoint:** `POST https://api.pushify.dev/api/v1/mcp` (self-hosted: `<API_BASE_URL>/api/v1/mcp`)
- **Transport:** Streamable HTTP, stateless; every message is one `POST` answered with JSON
  (`GET` and `DELETE` answer `405`). Source: `src/routes/mcp.ts`, tools in `src/services/mcp.service.ts`.
- **Auth:** an API key only (`Authorization: Bearer pk_live_…` or `X-API-Key: pk_live_…`); a
  dashboard session token is refused with `401`.

## Tools

| Tool | Returns | Scope (any one) |
|------|---------|-----------------|
| `list_projects` | id, name, status, branch, primary domain, production URL | `projects:read` |
| `get_project` | the above plus server, domains with SSL status, latest deployment (only if the key also has `deployments:read`) | `projects:read` |
| `list_deployments` | recent deployments (`limit` 1–50, default 10): status, trigger, branch, commit, failure reason | `deployments:read` |
| `get_deployment_logs` | last `lines` (1–1000, default 200) of the `build` or `deploy` log | `deployments:read`, `logs:read` |
| `list_servers` | status, setup status, size, disk size and disk usage % | `servers:read` |
| `get_deploy_status` | one deployment: status, queue position while pending, `finished`, failure reason | `deployments:read` |
| `trigger_deploy` | **writes:** starts a production deploy of `projectId` (optional `branch`, default the project's) and returns the new deployment | `deployments:write` |

`tools/list` only returns the tools the key may call: a read-only key never sees `trigger_deploy`,
and a key limited to projects never sees `list_servers`. `trigger_deploy` is the only tool
annotated `readOnlyHint: false`.

## Deploying from an agent

`trigger_deploy` does what `POST /api/v1/projects/:projectId/deployments` does, through the same
deploy service:

- **Scope:** the key needs `deployments:write`. A key without it (e.g. a read-only key) gets the
  error result `API key does not have required permissions (deployments:write)` and nothing is
  deployed. Give `deployments:read` too so the agent can follow the deploy with `get_deploy_status`.
- **Who may deploy:** the key's creator must be a member (or above) with access to the project;
  plan quotas, billing and a paused project refuse the deploy as on the dashboard.
- **Project-limited keys:** only their own projects can be deployed; any other is "not found".
- **Rate limit:** besides the plan's API rate limit, each deploy counts against the project's
  hourly deploy limit (`RATE_LIMIT_DEPLOY_TRIGGER_MAX`), shared with the REST deploy routes.
- **Audit log:** each deploy is recorded as `deployment.created`, source `api`, with the API key's
  id and name, `metadata.via: "mcp"` and the description "Triggered deployment via MCP …".
- **Branch, not commit:** the deploy builds the latest commit of the branch. There is no commit
  argument: a manual deploy does not pin a commit today.

## What the key is still limited by

The MCP server uses the same checks as the REST API:

- **Scopes:** a tool the key has no scope for is not listed, and calling it returns an error result
  and reads or changes nothing.
- **Project-limited keys:** only their own projects are listed; any other project is "not found".
  `list_servers` is refused (organization-wide data, as `GET /api/v1/servers` is).
- **The key's creator:** their role and, for a restricted member, their project list apply.
- **Organization 2FA:** while the organization requires 2FA and the key's creator has none, every
  request gets `403 ORG_2FA_REQUIRED`.
- **Rate limit:** every MCP message counts against the plan's API rate limit (`429` when exceeded;
  applies when `RATE_LIMIT_ENABLED` is on, as for the REST API).
- **Secrets:** no tool returns environment variables, webhook secrets or run specs. Logs and
  deployment error texts are masked again with the project's current secrets when read; if the
  masker cannot be built (e.g. the secret provider is down) the call fails instead of returning logs.

## Setup

1. Create an API key (dashboard, or `POST /api/v1/api-keys`) with only the scopes you need, e.g.
   `projects:read,deployments:read,logs:read,servers:read` to look, plus `deployments:write` if the
   agent may deploy, and limit it to projects if the agent should only reach some of them.
2. Add the server to your MCP client.

### Claude Code

```bash
export PUSHIFY_API_KEY=pk_live_...
claude mcp add --transport http pushify https://api.pushify.dev/api/v1/mcp \
  --header "Authorization: Bearer $PUSHIFY_API_KEY"
```

Or commit a project-level `.mcp.json` that reads the key from the environment (no secret in git):

```json
{
  "mcpServers": {
    "pushify": {
      "type": "http",
      "url": "https://api.pushify.dev/api/v1/mcp",
      "headers": { "Authorization": "Bearer ${PUSHIFY_API_KEY}" }
    }
  }
}
```

Then ask, for example: "Why did the last deployment of my api project fail?" (uses
`list_projects` → `list_deployments` → `get_deployment_logs`), or, with `deployments:write`,
"Deploy the release branch of my api project and tell me when it is live" (`trigger_deploy` →
`get_deploy_status`).

### Check it with curl

```bash
curl -sS https://api.pushify.dev/api/v1/mcp \
  -H "Authorization: Bearer $PUSHIFY_API_KEY" \
  -H "Content-Type: application/json" \
  -H "Accept: application/json, text/event-stream" \
  -d '{"jsonrpc":"2.0","id":1,"method":"tools/list"}'
```
