import { describe, it, expect } from 'vitest';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  buildDeployDiskCleanupPreviewScript,
  buildDeployDiskCleanupScript,
  describeCleanupForError,
  parseDeployDiskCleanupOutput,
  parseDeployDiskCleanupPreviewOutput,
  parseDockerCreatedAt,
  parseImageInventory,
  previewDeployDiskCleanup,
  runDeployDiskCleanup,
  selectOldProjectImages,
  summarizeDiskCleanup,
  IMAGE_INVENTORY_COMMAND,
  ROLLBACK_IMAGES_KEPT,
  type InventoryImage,
} from './deploy-disk-cleanup';
import type { SSHClient } from '../utils/ssh';

const day = (n: number) => `2026-11-${String(n).padStart(2, '0')} 12:00:00 +0000 UTC`;

/** One deploy of `repo`: the same image tagged `<commit>` and `deploy-<id>` (as remote-deployment does). */
function deploy(repo: string, n: number, extraTags: string[] = []): InventoryImage[] {
  const id = `sha256:${repo}-${n}`;
  return [`c${n}abcde`, `deploy-${n}0000000`, ...extraTags].map((tag) => ({
    repository: repo,
    tag,
    id,
    createdAt: day(n),
  }));
}

describe('selectOldProjectImages', () => {
  it('keeps the newest N images per project for rollback and removes the older ones', () => {
    // 8 deploys of one project, newest (day 8) is also `latest`
    const images = [1, 2, 3, 4, 5, 6, 7].flatMap((n) => deploy('pushify-shop', n)).concat(deploy('pushify-shop', 8, ['latest']));

    const refs = selectOldProjectImages(images, new Set(), 5);

    // days 4–8 survive (5 images, all their tags — the deploy-<id> tag is what quick rollback uses)
    for (const n of [4, 5, 6, 7, 8]) {
      expect(refs).not.toContain(`pushify-shop:deploy-${n}0000000`);
      expect(refs).not.toContain(`pushify-shop:c${n}abcde`);
    }
    expect(refs).not.toContain('pushify-shop:latest');
    expect(refs.sort()).toEqual(
      [1, 2, 3].flatMap((n) => [`pushify-shop:c${n}abcde`, `pushify-shop:deploy-${n}0000000`]).sort()
    );
  });

  it('never removes the image a container runs (or a stopped one uses), nor `latest`, however old', () => {
    const images = [
      ...deploy('pushify-shop', 1), // running (rolled back to an old image)
      ...deploy('pushify-shop', 2, ['latest']),
      ...[3, 4, 5, 6, 7, 8].flatMap((n) => deploy('pushify-shop', n)),
    ];

    const refs = selectOldProjectImages(images, new Set(['sha256:pushify-shop-1']), 5);

    expect(refs.some((r) => r.endsWith('c1abcde') || r.endsWith('deploy-10000000'))).toBe(false);
    expect(refs).not.toContain('pushify-shop:latest');
    expect(refs).not.toContain('pushify-shop:c2abcde');
    expect(refs).toEqual(['pushify-shop:c3abcde', 'pushify-shop:deploy-30000000']);
  });

  it('counts per project: one busy project does not push out another project’s rollback images', () => {
    const images = [
      ...[1, 2, 3, 4, 5, 6].flatMap((n) => deploy('pushify-shop', n)),
      ...[1, 2].flatMap((n) => deploy('pushify-blog', n)),
    ];
    const refs = selectOldProjectImages(images, new Set(), 5);
    expect(refs.every((r) => r.startsWith('pushify-shop:'))).toBe(true);
    expect(refs).toHaveLength(2);
  });

  it('leaves non-Pushify images, dangling ones and images of unknown age alone', () => {
    const images: InventoryImage[] = [
      ...[1, 2, 3].map((n) => ({ repository: 'postgres', tag: `1${n}`, id: `sha256:pg${n}`, createdAt: day(n) })),
      { repository: 'pushify-shop', tag: '<none>', id: 'sha256:dangling', createdAt: day(1) },
      { repository: 'pushify-shop', tag: 'weird', id: 'sha256:weird', createdAt: 'yesterday' },
      ...[2, 3].flatMap((n) => deploy('pushify-shop', n)),
    ];
    expect(selectOldProjectImages(images, new Set(), 1)).toEqual([
      'pushify-shop:c2abcde',
      'pushify-shop:deploy-20000000',
    ]);
  });

  it('defaults to the rollback window', () => {
    expect(ROLLBACK_IMAGES_KEPT).toBe(5);
    const images = [1, 2, 3, 4, 5].flatMap((n) => deploy('pushify-shop', n));
    expect(selectOldProjectImages(images, new Set())).toEqual([]);
  });
});

describe('parseImageInventory / parseDockerCreatedAt', () => {
  it('reads images and the images containers use', () => {
    const out = [
      'IMG|pushify-shop|abc1234|sha256:aaa|2026-11-10 16:36:00 +0000 UTC',
      'IMG|postgres|16|sha256:bbb|2026-10-01 10:00:00 +0200 CEST',
      'USE|sha256:aaa',
      '',
    ].join('\n');
    const { images, inUse } = parseImageInventory(out);
    expect(images).toEqual([
      { repository: 'pushify-shop', tag: 'abc1234', id: 'sha256:aaa', createdAt: '2026-11-10 16:36:00 +0000 UTC' },
      { repository: 'postgres', tag: '16', id: 'sha256:bbb', createdAt: '2026-10-01 10:00:00 +0200 CEST' },
    ]);
    expect([...inUse]).toEqual(['sha256:aaa']);
  });

  it('parses docker timestamps with their offset', () => {
    expect(parseDockerCreatedAt('2026-10-01 10:00:00 +0200 CEST')).toBe(Date.parse('2026-10-01T08:00:00Z'));
    expect(parseDockerCreatedAt('nonsense')).toBeNull();
  });

  it('lists every container’s image, stopped ones included', () => {
    expect(IMAGE_INVENTORY_COMMAND).toContain('docker ps -aq');
  });
});

describe('buildDeployDiskCleanupScript', () => {
  const script = buildDeployDiskCleanupScript(['pushify-shop:c1abcde', "pushify-x:it's"]);

  it('is valid shell', () => {
    const res = spawnSync('bash', ['-n'], { input: script });
    if (res.error) return; // no bash on this machine
    expect(res.status, String(res.stderr)).toBe(0);
    const empty = spawnSync('bash', ['-n'], { input: buildDeployDiskCleanupScript([]) });
    expect(empty.status, String(empty.stderr)).toBe(0);
  });

  it('never touches volumes and never forces a removal', () => {
    expect(script).not.toMatch(/volume|--volumes|system prune|container prune/);
    expect(script).not.toMatch(/docker\s+(rm|rmi)\s+-f|rm -v|image prune -a/);
    expect(script).not.toMatch(/docker\s+(stop|kill|restart|compose)\b/);
  });

  it('prunes all build cache and dangling images, removes only the chosen old images', () => {
    expect(script).toContain('docker builder prune -af >/dev/null 2>&1 || true');
    expect(script).toContain('docker image prune -f >/dev/null 2>&1 || true');
    expect(script).toContain("for ref in 'pushify-shop:c1abcde' 'pushify-x:it'\\''s'; do");
    expect(script).toContain('docker rmi "$ref"');
    expect(buildDeployDiskCleanupScript([])).not.toContain('docker rmi');
  });

  it('removes only dead Pushify containers — never databases or compose stacks', () => {
    expect(script).toContain('--filter status=dead');
    expect(script).toContain('/pushify-db-*) continue');
    expect(script).toContain('com.docker.compose.project');
  });

  it('runs against docker: removes the chosen images and only the plain dead app container', () => {
    // A fake `docker` (a shell function ahead of the script) that records every call and
    // answers the lookups: c1 a plain app container, c2 a database, c3 a compose service
    const dir = mkdtempSync(join(tmpdir(), 'pushify-cleanup-'));
    const log = join(dir, 'calls.log');
    writeFileSync(log, '');
    const fakeDocker = [
      'docker() {',
      `  echo "$*" >> '${log}'`,
      '  case "$1 $2" in',
      '    "ps -aq") echo c1; echo c2; echo c3; echo c4 ;;',
      '    "inspect --format") case "$4" in',
      "      c1) echo '/pushify-shop-blue|' ;;",
      "      c2) echo '/pushify-db-main|' ;;",
      "      c3) echo '/pushify-stack-web-1|pushify-stack' ;;",
      "      c4) echo '/someone-else|<no value>' ;;",
      '    esac ;;',
      "    \"system df\") echo 'DF|Local Volumes|5GB'; echo 'DF|Images|1GB' ;;",
      '  esac',
      '  return 0',
      '}',
    ].join('\n');

    const res = spawnSync('sh', [], {
      input: `${fakeDocker}\n${buildDeployDiskCleanupScript(['pushify-shop:c1abcde', 'pushify-shop:deploy-10000000'])}`,
      encoding: 'utf8',
    });
    if (res.error) return; // no sh on this machine
    const calls = readFileSync(log, 'utf8').trim().split('\n');
    rmSync(dir, { recursive: true, force: true });

    expect(calls.filter((c) => c.startsWith('rm '))).toEqual(['rm c1']);
    expect(calls.filter((c) => c.startsWith('rmi '))).toEqual(['rmi pushify-shop:c1abcde', 'rmi pushify-shop:deploy-10000000']);
    expect(calls).toContain('image prune -f');
    expect(calls).toContain('builder prune -af');
    const r = parseDeployDiskCleanupOutput(res.stdout);
    expect(r).toMatchObject({ ran: true, removedContainers: 1, removedImages: 2 });
    expect(r.usage.map((u) => u.type)).toEqual(['Local Volumes', 'Images']);
  });
});

describe('parseDeployDiskCleanupOutput', () => {
  it('reads what was freed and the largest items, biggest first', () => {
    const r = parseDeployDiskCleanupOutput(
      [
        'DF|Images|6.1GB',
        'DF|Containers|120MB',
        'DF|Local Volumes|20.4GB',
        'DF|Build Cache|0B',
        'PUSHIFY_DEPLOY_CLEANUP before=40000000000 after=36778774528 containers=1 images=6',
      ].join('\n')
    );
    expect(r).toMatchObject({ ran: true, freedBytes: 3221225472, removedContainers: 1, removedImages: 6 });
    expect(r.usage.map((u) => u.type)).toEqual(['Local Volumes', 'Images', 'Containers', 'Build Cache']);
    expect(describeCleanupForError(r)).toBe(
      'Automatic cleanup freed 3 GB; largest on disk: Local Volumes 20.4GB, Images 6.1GB, Containers 120MB.'
    );
  });

  it('is not-ran without the summary line', () => {
    const r = parseDeployDiskCleanupOutput('');
    expect(r.ran).toBe(false);
    expect(describeCleanupForError(r)).toBe('The automatic cleanup could not run.');
  });
});

describe('runDeployDiskCleanup', () => {
  it('removes the old images it found in the inventory', async () => {
    const commands: string[] = [];
    const ssh = {
      exec: async (cmd: string) => {
        commands.push(cmd);
        if (cmd === IMAGE_INVENTORY_COMMAND) {
          const lines = [1, 2, 3].flatMap((n) =>
            deploy('pushify-shop', n).map((i) => `IMG|${i.repository}|${i.tag}|${i.id}|${i.createdAt}`)
          );
          return { code: 0, stdout: lines.join('\n'), stderr: '' };
        }
        return { code: 0, stdout: 'PUSHIFY_DEPLOY_CLEANUP before=10 after=4 containers=0 images=2', stderr: '' };
      },
    } as unknown as SSHClient;

    const r = await runDeployDiskCleanup(ssh, 2);

    expect(r).toMatchObject({ ran: true, freedBytes: 6, removedImages: 2 });
    expect(commands[1]).toContain("for ref in 'pushify-shop:c1abcde' 'pushify-shop:deploy-10000000'; do");
  });

  it('never throws', async () => {
    const ssh = { exec: async () => { throw new Error('ssh down'); } } as unknown as SSHClient;
    expect((await runDeployDiskCleanup(ssh)).ran).toBe(false);
  });
});

describe('buildDeployDiskCleanupPreviewScript (dry run)', () => {
  const script = buildDeployDiskCleanupPreviewScript(['pushify-shop:c1abcde', "pushify-x:it's"]);

  it('is valid shell', () => {
    const res = spawnSync('bash', ['-n'], { input: script });
    if (res.error) return; // no bash on this machine
    expect(res.status, String(res.stderr)).toBe(0);
    const empty = spawnSync('bash', ['-n'], { input: buildDeployDiskCleanupPreviewScript([]) });
    expect(empty.status, String(empty.stderr)).toBe(0);
  });

  it('removes nothing: no rm, rmi, prune, volume command or container restart', () => {
    for (const s of [script, buildDeployDiskCleanupPreviewScript([])]) {
      expect(s).not.toMatch(/docker\s+(rm|rmi)\b|\bprune\b|volume|truncate|\brm\s/);
      expect(s).not.toMatch(/docker\s+(stop|kill|restart|compose|start)\b/);
    }
  });

  it('picks containers exactly as the cleanup does: dead pushify-* only, never databases or compose stacks', () => {
    const loop = (s: string) => s.split('\n').filter((l) => /status=dead|pushify-db-|compose\.project|\[ -n "\$compose" \]/.test(l));
    expect(loop(script)).toEqual(loop(buildDeployDiskCleanupScript([])));
  });

  it('runs against docker: only reads, and reports what the cleanup would remove', () => {
    // A fake `docker` that records every call. c1 a dead app container, c2 a database, c3 a compose
    // service, c4 someone else's; two dangling images, one of them used by a container.
    const dir = mkdtempSync(join(tmpdir(), 'pushify-preview-'));
    const log = join(dir, 'calls.log');
    writeFileSync(log, '');
    const fakeDocker = [
      'docker() {',
      `  echo "$*" >> '${log}'`,
      '  case "$1 $2" in',
      '    "ps -aq") echo c1; echo c2; echo c3; echo c4 ;;',
      '    "inspect --format") case "$4" in',
      "      c1) echo '/pushify-shop-blue|' ;;",
      "      c2) echo '/pushify-db-main|' ;;",
      "      c3) echo '/pushify-stack-web-1|pushify-stack' ;;",
      "      c4) echo '/someone-else|<no value>' ;;",
      '    esac ;;',
      '    "inspect --size") echo 2048 ;;',
      '    "images -q") echo sha256:dangling1; echo sha256:dangling-used ;;',
      '    "image inspect") case "$5" in',
      "      pushify-shop:c1abcde) echo 'sha256:old1|1000000' ;;",
      "      pushify-shop:deploy-10000000) echo 'sha256:old1|1000000' ;;",
      '      sha256:dangling1) echo 300000 ;;',
      '      sha256:dangling-used) echo 999999 ;;',
      '    esac ;;',
      "    \"system df\") echo 'DF|Images|1GB|300MB (30%)'; echo 'DF|Local Volumes|5GB|0B (0%)'; echo 'DF|Build Cache|2GB|1.5GB' ;;",
      '  esac',
      '  return 0',
      '}',
      'df() { echo "Filesystem 1-blocks Used Available Capacity Mounted"; echo "/dev/sda1 100 42000 58 42% /"; }',
    ].join('\n');

    const res = spawnSync('sh', [], {
      input: `${fakeDocker}\n${buildDeployDiskCleanupPreviewScript(['pushify-shop:c1abcde', 'pushify-shop:deploy-10000000'])}`,
      encoding: 'utf8',
    });
    if (res.error) return; // no sh on this machine
    const calls = readFileSync(log, 'utf8').trim().split('\n');
    rmSync(dir, { recursive: true, force: true });

    // Nothing that changes the host was called
    expect(calls.every((c) => /^(ps|inspect|images|image inspect|system df) /.test(c))).toBe(true);
    expect(calls.some((c) => /^(rm|rmi|image prune|builder prune|volume|system prune|container prune)\b/.test(c))).toBe(false);

    const p = parseDeployDiskCleanupPreviewOutput(res.stdout, new Set(['sha256:dangling-used']));
    expect(p.ran).toBe(true);
    expect(p.usedBytes).toBe(42000);
    expect(p.deadContainers).toEqual([{ name: 'pushify-shop-blue', sizeBytes: 2048 }]);
    expect(p.oldImages).toEqual([
      { ref: 'pushify-shop:c1abcde', id: 'sha256:old1', sizeBytes: 1000000 },
      { ref: 'pushify-shop:deploy-10000000', id: 'sha256:old1', sizeBytes: 1000000 },
    ]);
    expect(p.danglingImages).toEqual([{ id: 'sha256:dangling1', sizeBytes: 300000 }]);
    expect(p.buildCacheBytes).toBe(1.5e9);
    // Two tags of one image are counted once; the used dangling image not at all
    expect(p.estimatedFreedBytes).toBe(2048 + 1000000 + 300000 + 1.5e9);
    // Volumes are reported by docker system df but never counted as freeable
    expect(p.usage.map((u) => u.type)).toEqual(['Local Volumes', 'Build Cache', 'Images']);
  });
});

describe('parseDeployDiskCleanupPreviewOutput', () => {
  it('is not-ran without its summary line, and never reads a real cleanup as a preview (or the reverse)', () => {
    expect(parseDeployDiskCleanupPreviewOutput('').ran).toBe(false);
    expect(parseDeployDiskCleanupPreviewOutput('PUSHIFY_DEPLOY_CLEANUP before=10 after=4 containers=0 images=2').ran).toBe(false);
    expect(parseDeployDiskCleanupOutput('PUSHIFY_DISK_CLEANUP_PREVIEW used=10').ran).toBe(false);
  });

  it('reads a build cache with a percentage and skips images a container uses', () => {
    const p = parseDeployDiskCleanupPreviewOutput(
      ['OLD|pushify-a:x|sha256:a|10', 'DANGLING|sha256:b|5', 'DF|Build Cache|3GB|2GB (66%)', 'PUSHIFY_DISK_CLEANUP_PREVIEW used=1'].join('\n'),
      new Set(['sha256:a'])
    );
    expect(p.oldImages).toEqual([]);
    expect(p.buildCacheBytes).toBe(2e9);
    expect(p.estimatedFreedBytes).toBe(5 + 2e9);
  });
});

describe('previewDeployDiskCleanup', () => {
  it('reads the inventory and runs only the read-only preview, never the cleanup', async () => {
    const commands: string[] = [];
    const ssh = {
      exec: async (cmd: string) => {
        commands.push(cmd);
        if (cmd === IMAGE_INVENTORY_COMMAND) {
          const lines = [1, 2, 3].flatMap((n) =>
            deploy('pushify-shop', n).map((i) => `IMG|${i.repository}|${i.tag}|${i.id}|${i.createdAt}`)
          );
          return { code: 0, stdout: lines.join('\n'), stderr: '' };
        }
        return { code: 0, stdout: 'OLD|pushify-shop:c1abcde|sha256:pushify-shop-1|7\nPUSHIFY_DISK_CLEANUP_PREVIEW used=9', stderr: '' };
      },
    } as unknown as SSHClient;

    const p = await previewDeployDiskCleanup(ssh, 2);

    expect(commands).toHaveLength(2);
    expect(commands[1]).toBe(buildDeployDiskCleanupPreviewScript(['pushify-shop:c1abcde', 'pushify-shop:deploy-10000000']));
    expect(commands.join('\n')).not.toMatch(/docker\s+(rm|rmi)\b|\bprune\b/);
    expect(p).toMatchObject({ ran: true, estimatedFreedBytes: 7, usedBytes: 9 });
  });

  it('never throws', async () => {
    const ssh = { exec: async () => { throw new Error('ssh down'); } } as unknown as SSHClient;
    expect((await previewDeployDiskCleanup(ssh)).ran).toBe(false);
  });
});

describe('summarizeDiskCleanup', () => {
  it('says what was freed and removed', () => {
    const r = parseDeployDiskCleanupOutput('PUSHIFY_DEPLOY_CLEANUP before=4294967296 after=0 containers=1 images=3');
    expect(summarizeDiskCleanup(r)).toBe('Disk cleanup freed 4 GB (removed 3 old image tag(s), 1 dead container(s))');
    expect(summarizeDiskCleanup({ ...r, removedImages: 0, removedContainers: 0 })).toBe('Disk cleanup freed 4 GB');
  });
});
