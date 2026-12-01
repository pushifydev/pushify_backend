import { describe, it, expect, vi } from 'vitest';
import { Hono } from 'hono';
import { HTTPException } from 'hono/http-exception';

/**
 * The MCP trigger_deploy tool names its project in the tool arguments, not in the path, and passes
 * it to createDeploymentRateLimiter. It must count against the same per-project hourly limit as
 * POST /projects/:projectId/deployments, or an agent could deploy past it. In-memory store (no Redis).
 */
vi.mock('../lib/redis-client', () => ({ getOptionalRedis: () => null }));
vi.mock('../repositories/organization.repository', () => ({
  organizationRepository: { findById: async () => ({ plan: 'free' }) },
}));

const { createDeploymentRateLimiter } = await import('./rate-limit');
const { env } = await import('../config/env');

const P = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const Q = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';

function buildApp() {
  const app = new Hono();
  app.onError((err, c) => {
    if (err instanceof HTTPException) return c.json({ message: err.message }, err.status);
    return c.json({ message: 'internal' }, 500);
  });
  // REST: the project comes from the path
  app.post('/projects/:projectId/deployments', createDeploymentRateLimiter(), (c) => c.text('deployed'));
  // MCP: one path, the project comes from the tool arguments
  app.post('/mcp/:project', async (c) => {
    const project = c.req.param('project');
    await createDeploymentRateLimiter(() => project)(c, async () => {});
    return c.text('deployed');
  });
  return app;
}

describe('deploy-trigger rate limit', () => {
  it('counts MCP and REST deploys of one project together, and other projects apart', async () => {
    const app = buildApp();
    const max = env.RATE_LIMIT_DEPLOY_TRIGGER_MAX;

    for (let i = 0; i < max - 1; i++) {
      expect((await app.request(`/mcp/${P}`, { method: 'POST' })).status).toBe(200);
    }
    expect((await app.request(`/projects/${P}/deployments`, { method: 'POST' })).status).toBe(200);

    // The limit is used up for P, whichever way the next deploy comes in
    expect((await app.request(`/mcp/${P}`, { method: 'POST' })).status).toBe(429);
    expect((await app.request(`/projects/${P}/deployments`, { method: 'POST' })).status).toBe(429);

    // Another project has its own counter
    expect((await app.request(`/mcp/${Q}`, { method: 'POST' })).status).toBe(200);
    expect((await app.request(`/projects/${Q}/deployments`, { method: 'POST' })).status).toBe(200);
  });
});
