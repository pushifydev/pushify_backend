import { describe, it, expect, vi, beforeEach } from 'vitest';

/**
 * Regression: a compose-stack redeploy used to run `docker compose down` before building, so a
 * broken `build:` step left the project with no container at all and nginx answered 502 until
 * the next good deploy. The build now runs while the previous stack is still serving.
 *
 * And a redeploy that changed only runtime variables or replicas rebuilt every image all the
 * same; it now starts the images already on the server when nothing the build reads changed.
 */

const COMMIT = 'a'.repeat(40);

const state = {
  buildExit: 0,
  commands: [] as string[],
  /** What `git rev-parse HEAD` answers in the server checkout */
  head: COMMIT,
  /** A runtime-only variable, as `docker compose config` resolves it into `environment:` */
  runtimeValue: 'one',
  /** The image of the `web` service on the server; null = not there */
  imageId: 'sha256:111' as string | null,
  /** Registry images of the stack: name → ID on the server (null = not there) */
  serverImages: {} as Record<string, string | null>,
  /** What a pull of each of them brings: name → ID in the registry now */
  registryImages: {} as Record<string, string>,
  /** Files in the checkout that `cat` reads, by absolute path */
  files: {} as Record<string, string>,
  /** What the merge (`docker compose -f <their file> … config`) prints for a file with includes */
  merged: '',
  /** The merge fails with this on stderr */
  mergeError: '',
  /** Files written to the server, by path */
  uploads: {} as Record<string, string>,
};

const imageIdOf = (name: string) => (name === 'pushify-shop-web' ? state.imageId : state.serverImages[name] ?? null);
/** The single-quoted arguments of a command, in order */
const quotedArgs = (command: string) => [...command.matchAll(/'([^']*)'/g)].map((match) => match[1]);

vi.mock('./port-manager', () => ({
  getOrAssignPort: vi.fn(async () => ({ port: 5123, isNew: false })),
}));

const setupNginxAndDomain = vi.fn(async () => 'https://shop.example.com');
const openFirewallPort = vi.fn(async () => undefined);
vi.mock('./remote-deployment', () => ({ setupNginxAndDomain, openFirewallPort }));

vi.mock('../db', () => ({ db: { select: () => { throw new Error('no db in this test'); } } }));

const { deployComposeFromRepo } = await import('./compose-deploy');
const { getOrAssignPort } = await import('./port-manager');
const { planCompose, renderDeployableCompose } = await import('../lib/compose-project');
const { parse: parseYaml } = await import('yaml');
type Options = Parameters<typeof deployComposeFromRepo>[1];

const REPO = '/opt/pushify/apps/shop/repo';
const COMPOSE_FILE = `${REPO}/docker-compose.yml`;
const DEPLOYABLE = `${REPO}/docker-compose.pushify.yml`;

const COMPOSE_YAML = `services:
  web:
    build: .
    ports:
      - "3000:3000"
`;

/** `docker compose config`: the file resolved, runtime environment included */
function resolvedConfig() {
  return `name: pushify-shop
services:
  web:
    build:
      context: /opt/pushify/apps/shop/repo
      dockerfile: Dockerfile
    environment:
      GREETING: ${state.runtimeValue}
    ports:
      - mode: ingress
        target: 3000
        published: "5123"
`;
}

function fakeSsh() {
  return {
    async exec(command: string) {
      state.commands.push(command);
      const ok = (stdout = '') => ({ code: 0, stdout, stderr: '' });
      if (command.startsWith('docker compose version')) return ok('Docker Compose version v2.27.0');
      if (command.startsWith('cat ')) {
        const file = quotedArgs(command)[0];
        return file in state.files ? ok(state.files[file]) : { code: 1, stdout: '', stderr: 'No such file' };
      }
      if (command.startsWith('realpath ')) return ok(`${quotedArgs(command)[0]}\n`);
      const merge = / -f '[^']*\/(compose|docker-compose)\.ya?ml' -p '([^']+)' config$/.exec(command);
      if (merge) {
        if (state.mergeError) return { code: 1, stdout: '', stderr: state.mergeError };
        return ok(state.merged.replace(/__PROJECT__/g, merge[2]));
      }
      if (command.startsWith('git -C ') && command.includes(' rev-parse HEAD')) return ok(`${state.head}\n`);
      if (/ config 2>\/dev\/null$/.test(command)) return ok(resolvedConfig());
      if (/ config --images 2>\/dev\/null$/.test(command)) {
        return ok(`${['pushify-shop-web', ...Object.keys(state.serverImages)].join('\n')}\n`);
      }
      if (command.startsWith('docker image inspect')) {
        // `--format '{{.Id}}' 'a' 'b'`: the IDs of those found; any missing one fails the command
        const ids = quotedArgs(command).slice(1).map(imageIdOf);
        const found = ids.filter(Boolean).map((id) => `${id}\n`).join('');
        return ids.every(Boolean) ? ok(found) : { code: 1, stdout: found, stderr: 'No such image' };
      }
      if (command.startsWith('for image in ')) {
        const names = quotedArgs(command.slice(0, command.indexOf('; do')));
        return ok(names.map((name) => `${imageIdOf(name) ?? '-'}\n`).join(''));
      }
      if (/ pull (--policy missing )?--ignore-pull-failures 2>&1$/.test(command)) {
        const onlyMissing = command.includes('--policy missing');
        for (const [name, id] of Object.entries(state.registryImages)) {
          if (!onlyMissing || !state.serverImages[name]) state.serverImages[name] = id;
        }
        return ok();
      }
      if (/ build 2>&1$/.test(command)) {
        if (state.buildExit !== 0) {
          return { code: state.buildExit, stdout: '', stderr: 'failed to solve: npm run build exited 1' };
        }
        state.imageId = 'sha256:222';
        return ok('built');
      }
      if (/ ps -q 2>&1$/.test(command)) return ok('abc123\n');
      return ok();
    },
    async uploadFile(content: string, file: string) {
      state.uploads[file] = content;
    },
    async fileExists() {
      return false;
    },
  };
}

const progress: string[] = [];

function deploy(overrides: Partial<Options> = {}) {
  return deployComposeFromRepo(fakeSsh() as never, {
    server: { id: 'srv-1' } as never,
    projectId: 'proj-1',
    projectSlug: 'shop',
    deploySlug: 'shop',
    projectDir: '/opt/pushify/apps/shop',
    workDir: '/opt/pushify/apps/shop/repo',
    composeFile: COMPOSE_FILE,
    service: null,
    port: null,
    envVars: {},
    sharedHost: false,
    dockerConfig: null,
    commitHash: COMMIT,
    forceBuild: false,
    previous: null,
    onProgress: (message) => progress.push(message),
    ...overrides,
  });
}

/** A first deploy that built, recorded the way the worker stores it on the deployment row */
async function firstDeploy(overrides: Partial<Options> = {}) {
  const first = await deploy(overrides);
  state.commands = [];
  progress.length = 0;
  return { status: 'running', commitHash: COMMIT, buildMetadata: first.buildMetadata };
}

const indexOf = (re: RegExp) => state.commands.findIndex((c) => re.test(c));
const built = () => indexOf(/ build 2>&1$/) > -1;

beforeEach(() => {
  state.commands = [];
  state.buildExit = 0;
  state.head = COMMIT;
  state.runtimeValue = 'one';
  state.imageId = 'sha256:111';
  state.serverImages = {};
  state.registryImages = {};
  state.files = { [COMPOSE_FILE]: COMPOSE_YAML };
  state.merged = '';
  state.mergeError = '';
  state.uploads = {};
  progress.length = 0;
  vi.clearAllMocks();
});

describe('deployComposeFromRepo: a failed build leaves the previous stack serving', () => {
  it('build fails: the previous stack is never taken down and nginx is not touched', async () => {
    state.buildExit = 1;

    await expect(deploy()).rejects.toThrow(/Docker build failed/);

    expect(indexOf(/ build 2>&1$/)).toBeGreaterThan(-1);
    expect(indexOf(/ down /)).toBe(-1);
    expect(indexOf(/ up /)).toBe(-1);
    expect(setupNginxAndDomain).not.toHaveBeenCalled();
  });

  it('build succeeds: builds before stopping the previous stack, then starts without rebuilding', async () => {
    state.buildExit = 0;

    const result = await deploy();

    expect(result.success).toBe(true);
    const build = indexOf(/ build 2>&1$/);
    const down = indexOf(/ down /);
    const up = indexOf(/ up -d /);
    expect(build).toBeGreaterThan(-1);
    expect(down).toBeGreaterThan(build);
    expect(up).toBeGreaterThan(down);
    expect(state.commands[up]).not.toContain('--build');
    expect(setupNginxAndDomain).toHaveBeenCalledOnce();
  });
});

describe('deployComposeFromRepo: skips the build when its inputs did not change', () => {
  it('records the build inputs hash and the images it built', async () => {
    const result = await deploy();

    expect(result.buildMetadata).toEqual({
      composeBuildSkipped: false,
      composeInputsHash: expect.stringMatching(/^[0-9a-f]{64}$/),
      composeImages: { 'pushify-shop-web': 'sha256:222' },
    });
  });

  it('env-only redeploy: no build, the stack is started from the images on the server', async () => {
    const previous = await firstDeploy();
    state.runtimeValue = 'two';

    const result = await deploy({ previous, envVars: { GREETING: 'two' } });

    expect(built()).toBe(false);
    expect(progress).toContain('⏭️ Build inputs unchanged, build skipped — starting the images already on the server');
    expect(indexOf(/ up -d /)).toBeGreaterThan(indexOf(/ down /));
    expect(setupNginxAndDomain).toHaveBeenCalled();
    expect(result.buildMetadata).toEqual({ ...previous.buildMetadata, composeBuildSkipped: true });
  });

  it('a new commit builds', async () => {
    const previous = await firstDeploy();
    state.head = 'b'.repeat(40);

    await deploy({ previous, commitHash: 'b'.repeat(40) });

    expect(built()).toBe(true);
    expect(progress).toContain('🔨 Building images (a new commit)...');
  });

  it('a forced redeploy builds, and says so in the metadata', async () => {
    const previous = await firstDeploy();

    const result = await deploy({ previous, forceBuild: true });

    expect(built()).toBe(true);
    expect(result.buildMetadata.forceBuild).toBe(true);
    expect(result.buildMetadata.composeBuildSkipped).toBe(false);
  });

  it('an image no longer on the server builds', async () => {
    const previous = await firstDeploy();
    state.imageId = null;

    await deploy({ previous });

    expect(built()).toBe(true);
  });

  it('a previous deploy that failed builds', async () => {
    const previous = await firstDeploy();

    await deploy({ previous: { ...previous, status: 'failed' } });

    expect(built()).toBe(true);
  });
});

describe('deployComposeFromRepo: pull policy', () => {
  const pullIndex = () => indexOf(/ pull (--policy missing )?--ignore-pull-failures 2>&1$/);

  it('always (the default): pulls every image even when the build is skipped', async () => {
    state.serverImages = { 'redis:7': 'sha256:r1' };
    state.registryImages = { 'redis:7': 'sha256:r1' };
    const previous = await firstDeploy();

    await deploy({ previous });

    expect(built()).toBe(false);
    expect(pullIndex()).toBeGreaterThan(-1);
    expect(state.commands[pullIndex()]).not.toContain('--policy');
    expect(pullIndex()).toBeLessThan(indexOf(/ down /));
    expect(progress).toContain('⬇️ Pulling images (pull policy: always)...');
    expect(progress).toContain('✅ Images are up to date, nothing new pulled');
  });

  it('always: a moving tag is updated and the deploy log names the pulled images', async () => {
    state.serverImages = { 'postgres:16': null, 'redis:latest': 'sha256:r1' };
    state.registryImages = { 'postgres:16': 'sha256:p1', 'redis:latest': 'sha256:r1' };
    const previous = await firstDeploy({ pullPolicy: 'always' });
    state.registryImages['redis:latest'] = 'sha256:r2';

    await deploy({ previous, pullPolicy: 'always' });

    expect(state.serverImages['redis:latest']).toBe('sha256:r2');
    expect(progress).toContain('⬇️ Pulled 1 image(s): redis:latest (updated)');
    // The stack runs the new image: the build cache sees another image ID
    expect(progress).toContain(
      '🔨 Building images (the images on the server are not the ones the previous deploy ran)...'
    );
    expect(indexOf(/ up -d /)).toBeGreaterThan(pullIndex());
  });

  it('missing: pulls only images not on the server and keeps the tag already there', async () => {
    state.serverImages = { 'postgres:16': null, 'redis:latest': 'sha256:r1' };
    state.registryImages = { 'postgres:16': 'sha256:p1', 'redis:latest': 'sha256:r2' };

    await deploy({ pullPolicy: 'missing' });

    expect(state.commands[pullIndex()]).toContain(' pull --policy missing --ignore-pull-failures');
    expect(state.serverImages).toEqual({ 'postgres:16': 'sha256:p1', 'redis:latest': 'sha256:r1' });
    expect(progress).toContain('⬇️ Pulling images (pull policy: missing)...');
    expect(progress).toContain('⬇️ Pulled 1 image(s): postgres:16 (new)');
  });

  it('missing: every image on the server, nothing pulled and the build is skipped', async () => {
    state.serverImages = { 'redis:latest': 'sha256:r1' };
    state.registryImages = { 'redis:latest': 'sha256:r1' };
    const previous = await firstDeploy({ pullPolicy: 'missing' });
    state.registryImages['redis:latest'] = 'sha256:r2';

    await deploy({ previous, pullPolicy: 'missing' });

    expect(state.serverImages['redis:latest']).toBe('sha256:r1');
    expect(built()).toBe(false);
    expect(progress).toContain('✅ Nothing pulled: the images already on the server are kept (pull policy: missing)');
  });

  it('an unknown policy (an old row) behaves like always', async () => {
    await deploy({ pullPolicy: 'sometimes' as never });

    expect(state.commands[pullIndex()]).not.toContain('--policy');
    expect(progress).toContain('⬇️ Pulling images (pull policy: always)...');
  });
});

/**
 * Top-level `include:`. Before, the root file was planned, checked and rewritten on its own: a
 * root made only of includes was refused ("declares no services"), an included service could not
 * be the one served, its `ports:` stayed published on the host, and on a shared runner nothing in
 * an included file was checked. The tree is now merged first and everything reads the merge.
 */
describe('deployComposeFromRepo: compose files with include', () => {
  /** One fixture with every form: a single include, a path list, a nested include, an env_file */
  const INCLUDING = {
    [COMPOSE_FILE]: `include:
  - ./services/db/compose.yml
  - path:
      - ./services/web/compose.yml
      - ./services/web/compose.prod.yml
    env_file: ./services/web/web.env
`,
    [`${REPO}/services/db/compose.yml`]: `include:
  - ./cache/compose.yml
services:
  db:
    image: postgres:16
    ports: ["5432:5432"]
`,
    [`${REPO}/services/db/cache/compose.yml`]: 'services:\n  cache:\n    image: redis:7\n    ports: ["6379:6379"]\n',
    [`${REPO}/services/web/compose.yml`]: 'services:\n  web:\n    build: .\n    ports: ["3000:3000"]\n',
    [`${REPO}/services/web/compose.prod.yml`]: 'services:\n  web:\n    environment:\n      API_URL: ${API_URL}\n',
  };

  /** What `docker compose config` prints for it (__PROJECT__ is the -p name) */
  const MERGED = `name: __PROJECT__
services:
  cache:
    image: redis:7
    networks:
      default: null
    ports:
      - mode: ingress
        target: 6379
        published: "6379"
        protocol: tcp
  db:
    image: postgres:16
    networks:
      default: null
    ports:
      - mode: ingress
        target: 5432
        published: "5432"
        protocol: tcp
  web:
    build:
      context: ${REPO}/services/web
      dockerfile: Dockerfile
    environment:
      API_URL: https://api.example.com
    networks:
      default: null
    ports:
      - mode: ingress
        target: 3000
        published: "3000"
        protocol: tcp
networks:
  default:
    name: __PROJECT___default
`;

  const mergeIndex = () => indexOf(/ config$/);
  type Deployed = { name?: string; include?: unknown; services: Record<string, { ports?: unknown; build?: unknown }> };
  const deployed = () => parseYaml(state.uploads[DEPLOYABLE]) as Deployed;

  beforeEach(() => {
    state.files = { ...INCLUDING };
    state.merged = MERGED;
  });

  it('merges the include tree, serves an included service and takes every other port off the host', async () => {
    const result = await deploy({ service: 'web' });

    expect(result.success).toBe(true);
    expect(progress).toContain(
      '📎 Merging 4 included compose file(s): services/db/compose.yml, services/db/cache/compose.yml, ' +
        'services/web/compose.yml, services/web/compose.prod.yml'
    );
    // The merge reads their file with the project's variables, under the stack's own name
    const merge = state.commands[mergeIndex()];
    expect(merge).toContain(`--env-file '${REPO}/.env.pushify'`);
    expect(merge).toContain(`-f '${COMPOSE_FILE}' -p 'pushify-shop' config`);
    expect(state.uploads[`${REPO}/.env.pushify`]).toBeDefined();

    const file = deployed();
    expect(file.include).toBeUndefined();
    expect(file.name).toBe('pushify-shop');
    expect(file.services.web.ports).toEqual(['5123:3000']);
    expect(file.services.web.build).toEqual({ context: `${REPO}/services/web`, dockerfile: 'Dockerfile' });
    expect('ports' in file.services.db).toBe(false);
    expect('ports' in file.services.cache).toBe(false);
    expect(progress).toContain('🔒 Not publishing ports for cache, db — they are reachable inside the stack by name');
    // Everything after runs against the merged file
    expect(state.commands[indexOf(/ up -d /)]).toContain(`-f '${DEPLOYABLE}' -p 'pushify-shop'`);
  });

  it('a PR preview deploys the same fixture under its own stack name', async () => {
    const result = await deploy({ service: 'web', deploySlug: 'shop-pr-7' });

    expect(result.success).toBe(true);
    expect(state.commands[mergeIndex()]).toContain(`-f '${COMPOSE_FILE}' -p 'pushify-shop-pr-7' config`);
    expect(deployed().name).toBe('pushify-shop-pr-7');
    expect(deployed().services.web.ports).toEqual(['5123:3000']);
    expect(state.commands[indexOf(/ up -d /)]).toContain(`-p 'pushify-shop-pr-7'`);
    expect(getOrAssignPort).toHaveBeenCalledWith(expect.anything(), 'shop-pr-7', expect.anything());
  });

  it('on a shared runner, an included service is checked like any other', async () => {
    state.merged = MERGED.replace(
      '  web:\n',
      '  agent:\n    image: acme/agent\n    volumes:\n      - type: bind\n        source: /var/run/docker.sock\n        target: /var/run/docker.sock\n  web:\n'
    );

    await expect(deploy({ service: 'web', sharedHost: true })).rejects.toThrow(/service "agent".*Docker socket/);
    expect(getOrAssignPort).not.toHaveBeenCalled();
    expect(state.uploads[DEPLOYABLE]).toBeUndefined();
  });

  it('refuses an include outside the root directory before compose reads it', async () => {
    state.files[COMPOSE_FILE] = 'include:\n  - ../../other/repo/docker-compose.yml\n';

    await expect(deploy({ service: 'web' })).rejects.toThrow(
      /Refusing to deploy: docker-compose\.yml includes "\.\.\/\.\.\/other\/repo\/docker-compose\.yml", which is outside the project's root directory/
    );
    expect(mergeIndex()).toBe(-1);
    expect(state.uploads[DEPLOYABLE]).toBeUndefined();
  });

  it('a merge compose refuses fails the deploy with its reason, before anything is stopped', async () => {
    state.mergeError = 'services.web.build: include is not supported by this version';

    await expect(deploy({ service: 'web' })).rejects.toThrow(/could not merge the included compose files:\nservices\.web/);
    expect(indexOf(/ down /)).toBe(-1);
  });

  it('a file without include deploys exactly as before: no merge, the same rewritten file', async () => {
    state.files = { [COMPOSE_FILE]: COMPOSE_YAML };

    await deploy();

    expect(mergeIndex()).toBe(-1);
    expect(indexOf(/^realpath /)).toBe(-1);
    const planned = planCompose(COMPOSE_YAML);
    if ('error' in planned) throw new Error(planned.error);
    expect(state.uploads[DEPLOYABLE]).toBe(renderDeployableCompose(COMPOSE_YAML, planned.plan, { hostPort: 5123 }).yaml);
  });
});
