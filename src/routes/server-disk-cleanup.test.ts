import { describe, it, expect, vi, beforeEach } from 'vitest';
import { Hono, type Context } from 'hono';
import { OpenAPIHono } from '@hono/zod-openapi';

/**
 * POST /servers/:serverId/cleanup: owners and admins preview (default) or run the deploy-time safe
 * disk cleanup on a server. A dry run only reads the server; a real run takes the server's disk
 * cleanup lock, refuses while a deploy is going on and is audited (and so on the timeline).
 *
 * The real auth middleware, scope check, role check, route, cleanup library and lock run (the lock
 * on an in-memory Redis); key validation, the JWT check, membership, the database row, SSH and the
 * audit log are mocked. The fake SSH client records every command sent to the server.
 */
const { h } = vi.hoisted(() => ({
  h: {
    roles: {} as Record<string, string>,
    server: null as Record<string, unknown> | null,
    audit: [] as Array<Record<string, unknown>>,
    redis: new Map<string, string>(),
    commands: [] as string[],
    cleaned: false,
    sshFails: false,
    cleanupOutput: '',
    deployInProgress: false,
  },
}));

const KEYS: Record<string, { userId: string; scopes: string }> = {
  pk_live_owner_servers_read: { userId: 'u-owner', scopes: 'servers:read' },
  pk_live_owner_servers_write: { userId: 'u-owner', scopes: 'servers:read,servers:write' },
};

vi.mock('../db', () => ({ db: { query: { servers: { findFirst: async () => h.server } } } }));
vi.mock('../services/server.service', () => ({ serverService: {} }));
vi.mock('../repositories/metrics.repository', () => ({ metricsRepository: {} }));
vi.mock('../lib/server-key-removal', () => ({ UNINSTALL_SCRIPT_URL: 'https://example.com/uninstall.sh' }));
vi.mock('../lib/encryption', () => ({ decrypt: (v: string) => `decrypted:${v}` }));
vi.mock('../utils/ssh', () => ({
  SSHClient: class {
    async connect() {
      if (h.sshFails) throw new Error('SSH connection error: timed out');
    }
    async exec(cmd: string) {
      h.commands.push(cmd);
      if (cmd.startsWith('df -P /')) return { code: 0, stderr: '', stdout: h.cleaned ? '71 30000000 /' : '88 8000000 /' };
      if (cmd.startsWith('docker images --no-trunc')) return { code: 0, stderr: '', stdout: '' };
      if (cmd.includes('PUSHIFY_DISK_CLEANUP_PREVIEW')) {
        return {
          code: 0,
          stderr: '',
          stdout: ['CTR|pushify-old-blue|4096', 'DANGLING|sha256:d1|500000000', 'DF|Local Volumes|20GB|0B (0%)', 'DF|Build Cache|3GB|2GB', 'PUSHIFY_DISK_CLEANUP_PREVIEW used=88'].join('\n'),
        };
      }
      if (cmd.includes('PUSHIFY_DEPLOY_CLEANUP before=')) {
        h.cleaned = true;
        return { code: 0, stderr: '', stdout: h.cleanupOutput };
      }
      return { code: 0, stderr: '', stdout: '' };
    }
    disconnect() {}
  },
}));
vi.mock('../services/apikey.service', () => ({
  apiKeyService: {
    validate: vi.fn(async (token: string) =>
      KEYS[token]
        ? { userId: KEYS[token].userId, organizationId: 'org-1', apiKey: { id: 'key-1', name: 'k', scopes: KEYS[token].scopes } }
        : null
    ),
  },
  hasScope: (keyScopes: string, required: string) => keyScopes === '*' || keyScopes.split(',').includes(required),
}));
vi.mock('../lib/jwt', () => ({
  // `session-<role>` is a signed-in user with that role
  verifyToken: async (token: string) => ({ type: 'access', sub: `u-${token.replace('session-', '')}`, org: 'org-1' }),
}));
vi.mock('../lib/user-ban', () => ({ isUserBanned: async () => false, accountSuspendedError: () => new Error('banned') }));
vi.mock('../lib/deletion-lock', () => ({
  isAllowedWhilePendingDeletion: () => true,
  isOrganizationPendingDeletion: async () => false,
}));
vi.mock('../lib/org-two-factor', () => ({
  isExemptFromOrgTwoFactor: () => true,
  isOrganizationTwoFactorRequired: async () => false,
  userHasTwoFactorEnabled: async () => true,
  orgTwoFactorRequiredError: () => new Error('2fa required'),
}));
vi.mock('../middleware/rate-limit', () => ({
  applyPlanApiRateLimit: async (_c: unknown, next: () => Promise<void>) => next(),
}));
vi.mock('../repositories/organization.repository', () => ({
  organizationRepository: {
    findMember: async (_orgId: string, userId: string) => (h.roles[userId] ? { role: h.roles[userId], restrictedAccess: false } : null),
  },
}));
vi.mock('../lib/queue', () => ({ isQueueAvailable: () => false, addServerPatchJob: vi.fn(), getServerPatchQueue: () => null }));
vi.mock('../lib/server-auto-patch', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../lib/server-auto-patch')>()),
  hasDeployInProgress: async () => h.deployInProgress,
}));
vi.mock('../lib/redis-client', () => ({
  getOptionalRedis: () => ({
    set: async (key: string, value: string, _ex: string, _ttl: number, nx: string) => {
      if (nx === 'NX' && h.redis.has(key)) return null;
      h.redis.set(key, value);
      return 'OK';
    },
    get: async (key: string) => h.redis.get(key) ?? null,
    eval: async (_script: string, _n: number, key: string, token: string) => {
      if (h.redis.get(key) !== token) return 0;
      h.redis.delete(key);
      return 1;
    },
  }),
}));
vi.mock('../services/activity.service', () => ({
  activityService: {
    log: vi.fn(async (input: Record<string, unknown>) => {
      h.audit.push(input);
    }),
  },
}));

import { errorHandler } from '../middleware/error-handler';
import { t } from '../i18n';
import { serverDiskCleanupLockKey } from '../lib/server-disk-cleanup-lock';
import { serverRoutes } from './servers';

const SERVER_ID = '00000000-0000-4000-8000-000000000001';

const app = new Hono();
app.route('/api/v1/servers', serverRoutes);
app.onError((err, c) => errorHandler(err, c as Context));

const cleanup = (token: string, body?: unknown) =>
  app.request(`/api/v1/servers/${SERVER_ID}/cleanup`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${token}`,
      'x-forwarded-for': '203.0.113.7',
      ...(body === undefined ? {} : { 'content-type': 'application/json' }),
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });

async function errorOf(res: Response) {
  return ((await res.json()) as { error: { code?: string; message: string } }).error;
}

/** Commands that would change the host: what a dry run must never send. */
const DESTRUCTIVE = /docker\s+(rm|rmi)\b|\bprune\b|truncate/;

beforeEach(() => {
  vi.clearAllMocks();
  h.roles = { 'u-owner': 'owner', 'u-admin': 'admin', 'u-member': 'member', 'u-viewer': 'viewer' };
  h.server = {
    id: SERVER_ID,
    organizationId: 'org-1',
    name: 'byos-1',
    isManaged: false,
    status: 'running',
    setupStatus: 'completed',
    ipv4: '203.0.113.10',
    sshPrivateKey: 'encrypted-key',
  };
  h.audit = [];
  h.redis = new Map();
  h.commands = [];
  h.cleaned = false;
  h.sshFails = false;
  h.cleanupOutput = 'DF|Local Volumes|20GB\nDF|Images|1GB\nPUSHIFY_DEPLOY_CLEANUP before=9000000000 after=4705032704 containers=1 images=2';
  h.deployInProgress = false;
});

describe('dry run (the default)', () => {
  it.each([
    ['no body', undefined],
    ['dryRun: true', { dryRun: true }],
    ['an empty object', {}],
  ])('with %s: lists what would go, removes nothing, takes no lock and writes no audit entry', async (_label, body) => {
    const res = await cleanup('session-owner', body);
    expect(res.status).toBe(200);
    const json = (await res.json()) as { data: Record<string, unknown>; message: string };
    expect(json.data).toEqual({
      serverId: SERVER_ID,
      dryRun: true,
      usedPercentBefore: 88,
      usedPercentAfter: null,
      preview: {
        deadContainers: [{ name: 'pushify-old-blue', sizeBytes: 4096 }],
        oldImages: [],
        danglingImages: [{ id: 'sha256:d1', sizeBytes: 500000000 }],
        buildCacheBytes: 2e9,
        estimatedFreedBytes: 4096 + 500000000 + 2e9,
      },
      result: null,
    });
    expect(json.message).toMatch(/nothing was removed/);

    expect(h.commands.length).toBeGreaterThan(0);
    expect(h.commands.some((c) => DESTRUCTIVE.test(c))).toBe(false);
    expect(h.commands.some((c) => c.includes('PUSHIFY_DEPLOY_CLEANUP before='))).toBe(false);
    expect(h.cleaned).toBe(false);
    expect(h.redis.size).toBe(0);
    expect(h.audit).toEqual([]);
  });

  it('still previews while a cleanup or a deploy is going on: it only reads', async () => {
    h.redis.set(serverDiskCleanupLockKey(SERVER_ID), 'other');
    h.deployInProgress = true;
    const res = await cleanup('session-admin');
    expect(res.status).toBe(200);
    expect(h.commands.some((c) => DESTRUCTIVE.test(c))).toBe(false);
    expect(h.redis.get(serverDiskCleanupLockKey(SERVER_ID))).toBe('other');
  });

  it('502 SSH_ERROR when the server cannot be reached', async () => {
    h.sshFails = true;
    const res = await cleanup('session-owner');
    expect(res.status).toBe(502);
    expect((await errorOf(res)).code).toBe('SSH_ERROR');
    expect(h.audit).toEqual([]);
  });
});

describe('real run (dryRun: false)', () => {
  it.each(['owner', 'admin'])('an %s cleans the server: disk before and after, audited, lock released', async (role) => {
    const res = await cleanup(`session-${role}`, { dryRun: false });
    expect(res.status).toBe(200);
    const json = (await res.json()) as { data: Record<string, unknown>; message: string };
    expect(json.data).toEqual({
      serverId: SERVER_ID,
      dryRun: false,
      usedPercentBefore: 88,
      usedPercentAfter: 71,
      preview: null,
      result: {
        freedBytes: 4294967296,
        removedImages: 2,
        removedContainers: 1,
        usage: [
          { type: 'Local Volumes', size: '20GB', bytes: 20e9 },
          { type: 'Images', size: '1GB', bytes: 1e9 },
        ],
      },
    });
    const summary = 'Disk cleanup freed 4 GB (removed 2 old image tag(s), 1 dead container(s)); disk 88% → 71% used';
    expect(json.message).toBe(summary);

    // The deploy-time cleanup ran; nothing in it touches volumes
    expect(h.commands.some((c) => c.includes('PUSHIFY_DEPLOY_CLEANUP before='))).toBe(true);
    expect(h.commands.some((c) => /volume|system prune/.test(c))).toBe(false);
    expect(h.redis.size).toBe(0);

    expect(h.audit).toEqual([
      expect.objectContaining({
        organizationId: 'org-1',
        userId: `u-${role}`,
        action: 'server.disk_cleaned',
        description: `Server "byos-1": ${summary}`,
        metadata: {
          serverId: SERVER_ID,
          serverName: 'byos-1',
          usedPercentBefore: 88,
          usedPercentAfter: 71,
          summary,
          freedBytes: 4294967296,
          removedImages: 2,
          removedContainers: 1,
        },
        ipAddress: '203.0.113.7',
        source: 'ui',
      }),
    ]);
  });

  it('409 DISK_CLEANUP_IN_PROGRESS while another cleanup holds the server lock; nothing runs', async () => {
    h.redis.set(serverDiskCleanupLockKey(SERVER_ID), 'deploy-cleanup');
    const res = await cleanup('session-owner', { dryRun: false });
    expect(res.status).toBe(409);
    expect((await errorOf(res)).code).toBe('DISK_CLEANUP_IN_PROGRESS');
    expect(h.commands).toEqual([]);
    expect(h.audit).toEqual([]);
    expect(h.redis.get(serverDiskCleanupLockKey(SERVER_ID))).toBe('deploy-cleanup');
  });

  it('409 DEPLOY_IN_PROGRESS while a deploy is going on; nothing runs and the lock is given back', async () => {
    h.deployInProgress = true;
    const res = await cleanup('session-owner', { dryRun: false });
    expect(res.status).toBe(409);
    expect((await errorOf(res)).code).toBe('DEPLOY_IN_PROGRESS');
    expect(h.commands).toEqual([]);
    expect(h.redis.size).toBe(0);
  });

  it('two requests at once: the second gets 409, the first cleans', async () => {
    const [a, b] = await Promise.all([
      cleanup('session-owner', { dryRun: false }),
      cleanup('session-admin', { dryRun: false }),
    ]);
    expect([a.status, b.status].sort()).toEqual([200, 409]);
    expect(h.commands.filter((c) => c.includes('PUSHIFY_DEPLOY_CLEANUP before='))).toHaveLength(1);
  });

  it('502 SSH_ERROR when the server cannot be reached: audited as failed, lock released', async () => {
    h.sshFails = true;
    const res = await cleanup('session-owner', { dryRun: false });
    expect(res.status).toBe(502);
    expect((await errorOf(res)).code).toBe('SSH_ERROR');
    expect(h.audit).toEqual([
      expect.objectContaining({
        action: 'server.disk_cleanup_failed',
        metadata: expect.objectContaining({ serverId: SERVER_ID, code: 'SSH_ERROR' }),
      }),
    ]);
    expect(h.redis.size).toBe(0);
  });

  it('502 DISK_CLEANUP_FAILED when the cleanup script gave no result: audited as failed', async () => {
    h.cleanupOutput = '';
    const res = await cleanup('session-owner', { dryRun: false });
    expect(res.status).toBe(502);
    expect((await errorOf(res)).code).toBe('DISK_CLEANUP_FAILED');
    expect(h.audit).toEqual([expect.objectContaining({ action: 'server.disk_cleanup_failed' })]);
    expect(h.redis.size).toBe(0);
  });
});

describe('who may clean a server', () => {
  it.each(['member', 'viewer'])('a %s gets 403, even for a dry run, and nothing is sent to the server', async (role) => {
    for (const body of [undefined, { dryRun: false }]) {
      const res = await cleanup(`session-${role}`, body);
      expect(res.status).toBe(403);
      expect((await errorOf(res)).message).toBe(t('en', 'errors', 'forbidden'));
    }
    expect(h.commands).toEqual([]);
    expect(h.audit).toEqual([]);
  });

  it('an API key needs servers:write and acts with the role of its creator', async () => {
    const denied = await cleanup('pk_live_owner_servers_read');
    expect(denied.status).toBe(403);
    expect((await errorOf(denied)).message).toBe(t('en', 'apiKeys', 'insufficientScope'));
    expect(h.commands).toEqual([]);

    const res = await cleanup('pk_live_owner_servers_write', { dryRun: false });
    expect(res.status).toBe(200);
    expect(h.audit[0]).toMatchObject({ action: 'server.disk_cleaned', userId: 'u-owner', source: 'api' });
  });
});

describe('servers that cannot be cleaned', () => {
  it('404 for a server of another organization (or none)', async () => {
    h.server = null;
    expect((await cleanup('session-owner')).status).toBe(404);
    expect(h.commands).toEqual([]);
  });

  it.each([
    [{ setupStatus: 'installing' }, 'SERVER_NOT_READY'],
    [{ status: 'stopped' }, 'SERVER_NOT_READY'],
    [{ sshPrivateKey: null }, 'SSH_UNAVAILABLE'],
  ])('400 for %o', async (patch, code) => {
    Object.assign(h.server!, patch);
    const res = await cleanup('session-owner', { dryRun: false });
    expect(res.status).toBe(400);
    expect((await errorOf(res)).code).toBe(code);
    expect(h.redis.size).toBe(0);
    expect(h.commands).toEqual([]);
  });

  it('400 for a dryRun that is not a boolean', async () => {
    expect((await cleanup('session-owner', { dryRun: 'false' })).status).toBe(400);
    expect(h.commands).toEqual([]);
  });
});

describe('OpenAPI', () => {
  it('documents the route and its schemas', () => {
    const docApp = new OpenAPIHono();
    docApp.route('/api/v1/servers', serverRoutes);
    const doc = docApp.getOpenAPI31Document({ openapi: '3.1.0', info: { title: 't', version: '0' } });
    expect(doc.paths?.['/api/v1/servers/{serverId}/cleanup']?.post).toBeDefined();
    const schemas = doc.components?.schemas ?? {};
    expect(Object.keys(schemas)).toEqual(
      expect.arrayContaining(['ServerDiskCleanupRequest', 'ServerDiskCleanup', 'ServerDiskCleanupPreview', 'ServerDiskCleanupResult'])
    );
  });
});
