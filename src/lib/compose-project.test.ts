import { describe, it, expect } from 'vitest';
import { parse as parseYaml } from 'yaml';
import { composeIncludes, containerPortOf, planCompose, renderDeployableCompose } from './compose-project';

const plan = (yaml: string, options?: { service?: string | null; port?: number | null }) => {
  const result = planCompose(yaml, options);
  if ('error' in result) throw new Error(result.error);
  return result.plan;
};
const failure = (yaml: string, options?: { service?: string | null; port?: number | null }) => {
  const result = planCompose(yaml, options);
  return 'error' in result ? result.error : null;
};

const stack = `
services:
  web:
    image: nginx
    ports:
      - "8080:80"
  db:
    image: postgres:16
    ports:
      - "5432:5432"
  worker:
    image: acme/worker
`;

describe('containerPortOf', () => {
  it('takes the container side, whatever the shape', () => {
    expect(containerPortOf('8080:80')).toBe(80);
    expect(containerPortOf('127.0.0.1:8080:80')).toBe(80);
    expect(containerPortOf('80')).toBe(80);
    expect(containerPortOf(80)).toBe(80);
    expect(containerPortOf('8080:80/tcp')).toBe(80);
    expect(containerPortOf({ target: 3000, published: 8080 })).toBe(3000);
  });

  it('has no answer for a range or nonsense', () => {
    expect(containerPortOf('8000-8010:8000-8010')).toBeNull();
    expect(containerPortOf('nope')).toBeNull();
    expect(containerPortOf(undefined)).toBeNull();
  });
});

describe('planCompose', () => {
  it('serves the one service that publishes a port', () => {
    const result = plan(`
services:
  web:
    image: nginx
    ports: ["8080:80"]
  db:
    image: postgres:16
`);
    expect(result.service).toBe('web');
    expect(result.containerPort).toBe(80);
  });

  it('asks which one when several publish, instead of guessing', () => {
    expect(failure(stack)).toMatch(/More than one service publishes a port \(web, db\)/);
  });

  it('uses the service the project named', () => {
    expect(plan(stack, { service: 'db' })).toMatchObject({ service: 'db', containerPort: 5432 });
  });

  it('lets the project override the port too', () => {
    expect(plan(stack, { service: 'web', port: 3000 }).containerPort).toBe(3000);
  });

  it('says which services exist when the named one is not there', () => {
    expect(failure(stack, { service: 'api' })).toMatch(/no service "api".*web, db, worker/);
  });

  it('refuses a service with no port rather than serving nothing', () => {
    expect(failure(stack, { service: 'worker' })).toMatch(/publishes no port/);
    expect(failure(`
services:
  web:
    image: nginx
`)).toMatch(/No service in the compose file publishes a port/);
  });

  it('refuses a file that is not a compose file', () => {
    expect(failure('services: [')).toMatch(/not valid YAML/);
    expect(failure('name: my-stack')).toMatch(/no services/);
    expect(failure('')).toMatch(/no services/);
  });
});

describe('renderDeployableCompose', () => {
  /**
   * Regression: this was an override file with `ports: []`, and compose *appends* to `ports:`
   * instead of replacing it — so every original mapping survived and the api stayed published on
   * the host. The e2e caught it. What deploys is a rewritten copy of the file.
   */
  it('publishes the served service and takes every other port off the host', () => {
    const { yaml, dropped } = renderDeployableCompose(stack, plan(stack, { service: 'web' }), {
      hostPort: 5010,
      bindAddress: '127.0.0.1',
    });
    const parsed = parseYaml(yaml) as { services: Record<string, { ports?: string[]; image?: string }> };
    expect(parsed.services.web.ports).toEqual(['127.0.0.1:5010:80']);
    // Not an empty list — the key is gone, because an empty list would have been merged away
    expect(parsed.services.db.ports).toBeUndefined();
    expect('ports' in parsed.services.db).toBe(false);
    expect(dropped).toEqual(['db']);
  });

  it('keeps everything else of the file as it was', () => {
    const { yaml } = renderDeployableCompose(stack, plan(stack, { service: 'web' }), { hostPort: 5010 });
    const parsed = parseYaml(yaml) as {
      services: Record<string, { image?: string; environment?: Record<string, string>; depends_on?: string[]; ports?: string[] }>;
    };
    expect(parsed.services.web.ports).toEqual(['5010:80']);
    expect(parsed.services.db.image).toBe('postgres:16');
    expect(parsed.services.worker.image).toBe('acme/worker');
    // A service that published nothing is untouched
    expect('ports' in parsed.services.worker).toBe(false);
  });

  it('carries the rest of a service through — env, volumes, depends_on', () => {
    const source = `
services:
  web:
    image: nginx
    ports: ["8080:80"]
    environment:
      API: http://api:4000
    depends_on: [api]
    volumes:
      - ./site:/usr/share/nginx/html
  api:
    image: acme/api
    ports: ["4000:4000"]
`;
    const { yaml } = renderDeployableCompose(source, plan(source, { service: 'web' }), { hostPort: 5010 });
    const parsed = parseYaml(yaml) as {
      services: Record<string, { environment?: Record<string, string>; depends_on?: string[]; volumes?: string[]; ports?: string[] }>;
    };
    expect(parsed.services.web.environment).toEqual({ API: 'http://api:4000' });
    expect(parsed.services.web.depends_on).toEqual(['api']);
    expect(parsed.services.web.volumes).toEqual(['./site:/usr/share/nginx/html']);
    expect(parsed.services.api.ports).toBeUndefined();
  });
});

describe('composeIncludes', () => {
  const ROOT = '/opt/pushify/apps/shop/repo';
  const DB = `services:
  db:
    image: postgres:16
    ports: ["5432:5432"]
`;

  /** A checkout in memory: path → contents, and symlinked directories (link → where it points) */
  function checkout(files: Record<string, string>, links: Record<string, string> = {}) {
    const reads: string[] = [];
    const reader = {
      async realpath(file: string) {
        for (const [link, target] of Object.entries(links)) {
          if (file === link || file.startsWith(`${link}/`)) return `${target}${file.slice(link.length)}`;
        }
        return file;
      },
      async read(file: string) {
        reads.push(file);
        return files[file] ?? null;
      },
    };
    return { reader, reads };
  }

  const includes = (composeYaml: string, files: Record<string, string>, options: { composeFile?: string; links?: Record<string, string> } = {}) => {
    const { reader } = checkout(files, options.links);
    return composeIncludes(options.composeFile ?? `${ROOT}/compose.yml`, composeYaml, ROOT, reader);
  };

  it('a file without include: nothing to merge, nothing read', async () => {
    const { reader, reads } = checkout({});
    expect(await composeIncludes(`${ROOT}/compose.yml`, stack, ROOT, reader)).toEqual({ files: [] });
    expect(await composeIncludes(`${ROOT}/compose.yml`, 'services: [', ROOT, reader)).toEqual({ files: [] });
    expect(reads).toEqual([]);
  });

  it('a single include, from a root file with no services of its own', async () => {
    expect(await includes('include:\n  - ./db/compose.yml\n', { [`${ROOT}/db/compose.yml`]: DB })).toEqual({
      files: [`${ROOT}/db/compose.yml`],
    });
  });

  it('a path list: the included file and its override', async () => {
    const result = await includes(
      `include:
  - path:
      - ./api/compose.yml
      - ./api/compose.override.yml
services:
  web:
    image: nginx
`,
      { [`${ROOT}/api/compose.yml`]: DB, [`${ROOT}/api/compose.override.yml`]: 'services:\n  db:\n    image: postgres:17\n' }
    );
    expect(result).toEqual({ files: [`${ROOT}/api/compose.yml`, `${ROOT}/api/compose.override.yml`] });
  });

  it('nested includes resolve from the included file’s own directory', async () => {
    const result = await includes('include:\n  - ./stack/compose.yml\n', {
      [`${ROOT}/stack/compose.yml`]: 'include:\n  - ./db/compose.yml\n  - ../shared/cache.yml\n',
      [`${ROOT}/stack/db/compose.yml`]: DB,
      [`${ROOT}/shared/cache.yml`]: 'services:\n  cache:\n    image: redis:7\n',
    });
    expect(result).toEqual({
      files: [`${ROOT}/stack/compose.yml`, `${ROOT}/stack/db/compose.yml`, `${ROOT}/shared/cache.yml`],
    });
  });

  it('an env_file and project_directory inside the root directory', async () => {
    const result = await includes(
      `include:
  - path: ./db/compose.yml
    env_file: ./db/db.env
    project_directory: ./db
`,
      { [`${ROOT}/db/compose.yml`]: DB }
    );
    expect(result).toEqual({ files: [`${ROOT}/db/compose.yml`] });
  });

  it('a monorepo: a compose file in a subdirectory may include a sibling directory', async () => {
    const result = await includes('include:\n  - ../../shared/compose.yml\n', { [`${ROOT}/shared/compose.yml`]: DB }, {
      composeFile: `${ROOT}/apps/web/compose.yml`,
    });
    expect(result).toEqual({ files: [`${ROOT}/shared/compose.yml`] });
  });

  it('refuses an include outside the root directory, at any depth', async () => {
    const outside = /outside the project's root directory/;
    expect(await includes('include:\n  - ../other/compose.yml\n', {})).toEqual({ error: expect.stringMatching(outside) });
    expect(await includes('include:\n  - /opt/pushify/apps/other/repo/compose.yml\n', {})).toEqual({
      error: expect.stringMatching(outside),
    });
    expect(
      await includes('include:\n  - ./stack/compose.yml\n', { [`${ROOT}/stack/compose.yml`]: 'include:\n  - ../../x.yml\n' })
    ).toEqual({ error: expect.stringMatching(/^stack\/compose\.yml includes "\.\.\/\.\.\/x\.yml", which is outside/) });
  });

  it('refuses an env_file or project_directory outside the root directory', async () => {
    const outside = { error: expect.stringMatching(/outside the project's root directory/) };
    expect(
      await includes('include:\n  - path: ./db/compose.yml\n    env_file: ../../other/repo/.env.pushify\n', {
        [`${ROOT}/db/compose.yml`]: DB,
      })
    ).toEqual(outside);
    expect(
      await includes('include:\n  - path: ./db/compose.yml\n    project_directory: /etc\n', { [`${ROOT}/db/compose.yml`]: DB })
    ).toEqual(outside);
  });

  it('refuses a symlink in the repository that points outside it', async () => {
    const result = await includes(
      'include:\n  - ./shared/compose.yml\n',
      { [`${ROOT}/shared/compose.yml`]: DB },
      { links: { [`${ROOT}/shared`]: '/opt/pushify/apps/other/repo' } }
    );
    expect(result).toEqual({ error: expect.stringMatching(/outside the project's root directory/) });
  });

  it('refuses remote includes and paths with variables', async () => {
    expect(await includes('include:\n  - oci://docker.io/acme/stack:1\n', {})).toEqual({
      error: expect.stringMatching(/remote includes are not supported/),
    });
    expect(await includes('include:\n  - https://github.com/acme/stack.git\n', {})).toEqual({
      error: expect.stringMatching(/remote includes are not supported/),
    });
    expect(await includes('include:\n  - ${STACK_DIR}/compose.yml\n', {})).toEqual({
      error: expect.stringMatching(/variables are not supported/),
    });
  });

  it('says which file is missing, and refuses a cycle or a malformed entry', async () => {
    expect(await includes('include:\n  - ./db/compose.yml\n', {})).toEqual({
      error: 'compose.yml includes "./db/compose.yml", but there is no such file',
    });
    expect(
      await includes('include:\n  - ./a.yml\n', {
        [`${ROOT}/a.yml`]: 'include:\n  - ./b.yml\n',
        [`${ROOT}/b.yml`]: 'include:\n  - ./a.yml\n',
      })
    ).toEqual({ error: 'Include cycle: compose.yml → a.yml → b.yml → a.yml' });
    expect(await includes('include: ./db/compose.yml\n', {})).toEqual({ error: expect.stringMatching(/must be a list/) });
    expect(await includes('include:\n  - env_file: ./x.env\n', {})).toEqual({
      error: expect.stringMatching(/must be a file path or \{ path/),
    });
  });
});
