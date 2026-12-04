import path from 'path';
import { parse as parseYaml, stringify as stringifyYaml } from 'yaml';

/**
 * A `docker-compose.yml` the customer wrote, in their own repository.
 *
 * The marketplace already deploys stacks, but from compose files we wrote and ship. A customer's
 * file is not ours: it decides which service the world reaches, which ports it publishes, and
 * what it mounts. This module answers those questions before anything runs — together with
 * `lib/host-access-guard.ts`, which refuses the directives that would hand over the host.
 */

/** Read in this order, like `docker compose` itself. */
export const COMPOSE_FILENAMES = ['compose.yaml', 'compose.yml', 'docker-compose.yaml', 'docker-compose.yml'];

export interface ComposeService {
  image?: unknown;
  build?: unknown;
  ports?: unknown;
  [key: string]: unknown;
}

export interface ComposePlan {
  /** The service nginx proxies to */
  service: string;
  /** The port inside that container */
  containerPort: number;
  /** Every service, so ports can be rewritten */
  services: Record<string, ComposeService>;
}

/** `"8080:80"`, `"127.0.0.1:8080:80"`, `"80"`, `{ target: 80, published: 8080 }`, `"80/tcp"`. */
export function containerPortOf(entry: unknown): number | null {
  if (typeof entry === 'number') return Number.isInteger(entry) ? entry : null;
  if (entry && typeof entry === 'object') {
    const target = (entry as { target?: unknown }).target;
    const port = typeof target === 'number' ? target : parseInt(String(target ?? ''), 10);
    return Number.isInteger(port) ? port : null;
  }
  if (typeof entry !== 'string') return null;

  // Strip the protocol, then take the last colon-separated part: that is always the container side
  const withoutProtocol = entry.trim().split('/')[0];
  const last = withoutProtocol.split(':').pop() ?? '';
  // A range ("8000-8010") has no single port to proxy to
  if (last.includes('-')) return null;
  const port = parseInt(last, 10);
  return Number.isInteger(port) && port > 0 && port < 65536 ? port : null;
}

/**
 * Which service the world should reach. The customer names it when the file is ambiguous;
 * otherwise the single service that publishes a port is the obvious answer, and anything else
 * is refused with what to set rather than guessed at.
 */
export function planCompose(
  composeYaml: string,
  options: { service?: string | null; port?: number | null } = {}
): { plan: ComposePlan } | { error: string } {
  let parsed: unknown;
  try {
    parsed = parseYaml(composeYaml);
  } catch (err) {
    return { error: `The compose file is not valid YAML: ${err instanceof Error ? err.message : String(err)}` };
  }
  const services = (parsed as { services?: unknown })?.services;
  if (!services || typeof services !== 'object' || Array.isArray(services)) {
    return { error: 'The compose file declares no services' };
  }
  const entries = services as Record<string, ComposeService>;
  const names = Object.keys(entries);
  if (names.length === 0) return { error: 'The compose file declares no services' };

  if (options.service) {
    const service = entries[options.service];
    if (!service) {
      return { error: `The compose file has no service "${options.service}" (it has: ${names.join(', ')})` };
    }
    const port = options.port ?? firstPort(service);
    if (!port) {
      return {
        error: `Service "${options.service}" publishes no port, so there is nothing to serve. Add a ports: entry, or set the port in the project's settings.`,
      };
    }
    return { plan: { service: options.service, containerPort: port, services: entries } };
  }

  const publishing = names.filter((name) => firstPort(entries[name]) !== null);
  if (publishing.length === 1) {
    return {
      plan: { service: publishing[0], containerPort: options.port ?? firstPort(entries[publishing[0]])!, services: entries },
    };
  }
  if (publishing.length === 0) {
    return {
      error: `No service in the compose file publishes a port. Add a ports: entry to the one that serves the site, or name it in the project's settings (services: ${names.join(', ')}).`,
    };
  }
  return {
    error: `More than one service publishes a port (${publishing.join(', ')}). Name the one to serve in the project's settings.`,
  };
}

function firstPort(service: ComposeService | undefined): number | null {
  const ports = Array.isArray(service?.ports) ? service!.ports : [];
  for (const entry of ports) {
    const port = containerPortOf(entry);
    if (port !== null) return port;
  }
  return null;
}

/**
 * The compose file Pushify actually deploys: the customer's, with its ports decided here.
 *
 * This is a rewritten copy, not an override file. Compose *merges* `ports:` by appending, so an
 * override listing `ports: []` leaves the original mapping in place — the database stayed on the
 * host exactly as before (the e2e caught this). Replacing the file is the only way to be sure.
 *
 * The public service is published on the host port nginx proxies; every other service publishes
 * nothing. Left alone, `ports: "5432:5432"` on a database would put it on the internet — on a
 * shared runner that is everyone's problem, and on the customer's own server it is a surprise
 * nobody asked for. Services still reach each other by name on the stack's network, which is what
 * compose files expect.
 */
export function renderDeployableCompose(
  composeYaml: string,
  plan: ComposePlan,
  options: { hostPort: number; bindAddress?: string }
): { yaml: string; dropped: string[] } {
  const document = parseYaml(composeYaml) as { services: Record<string, ComposeService> };
  const bind = options.bindAddress ? `${options.bindAddress}:` : '';
  const dropped: string[] = [];

  for (const [name, service] of Object.entries(document.services)) {
    if (name === plan.service) {
      service.ports = [`${bind}${options.hostPort}:${plan.containerPort}`];
      continue;
    }
    if (Array.isArray(service?.ports) && service.ports.length > 0) {
      delete service.ports;
      dropped.push(name);
    }
  }

  return { yaml: stringifyYaml(document), dropped };
}

/**
 * Top-level `include:` — a compose file that pulls in others: `include: [./db/compose.yml]`, the
 * long form with a `path:` list, `env_file:` and `project_directory:`, nested to any depth.
 *
 * Planning, the host-access guard and the port rewrite read `services:` of one file, so a file
 * with includes is merged into one first (`docker compose config`, on the server) and they read
 * the merged file — otherwise an included service kept its `ports:` on the host and was never
 * checked. Before compose reads anything, every file an include names is checked here, through
 * nested includes too: it must be inside the project's root directory (its real path as well, so
 * a symlink in the repository cannot point elsewhere), in the repository rather than remote, and
 * named without variables, which could only be checked once compose had filled them in.
 */
export interface ComposeIncludeReader {
  /** The path with symlinks resolved, or null when it cannot be resolved */
  realpath(file: string): Promise<string | null>;
  /** The file's contents, or null when it cannot be read */
  read(file: string): Promise<string | null>;
}

/** `oci://…`, `https://…/repo.git`, `git@host:repo` — not a file of the checkout */
const REMOTE_INCLUDE = /^([a-z][a-z0-9+.-]*:\/\/|git@)/i;

/** An include tree this large (or a symlink loop) is refused rather than followed */
const MAX_INCLUDED_FILES = 50;

interface ComposeIncludeEntry {
  paths: string[];
  envFiles: string[];
  projectDirectory: string | null;
}

function stringList(value: unknown): string[] | null {
  if (typeof value === 'string') return [value];
  if (Array.isArray(value) && value.every((item) => typeof item === 'string')) return value as string[];
  return null;
}

function includeEntries(value: unknown, where: string): ComposeIncludeEntry[] | { error: string } {
  if (!Array.isArray(value)) return { error: `${where}: include: must be a list of files` };
  const entries: ComposeIncludeEntry[] = [];
  for (const item of value) {
    if (typeof item === 'string') {
      entries.push({ paths: [item], envFiles: [], projectDirectory: null });
      continue;
    }
    const entry = (item && typeof item === 'object' ? item : {}) as Record<string, unknown>;
    const paths = stringList(entry.path);
    const envFiles = entry.env_file === undefined ? [] : stringList(entry.env_file);
    const projectDirectory = entry.project_directory ?? null;
    if (!paths || paths.length === 0 || !envFiles || (projectDirectory !== null && typeof projectDirectory !== 'string')) {
      return { error: `${where}: an include: entry must be a file path or { path, env_file, project_directory }` };
    }
    entries.push({ paths, envFiles, projectDirectory });
  }
  return entries;
}

/**
 * The files a compose file includes, checked as above; `files` is empty when it includes nothing
 * (or is not valid YAML, which planning reports). Relative paths resolve the way compose resolves
 * them: from the including file's project directory (its own directory unless the include set
 * `project_directory:`). Where those two differ, both are checked.
 */
export async function composeIncludes(
  composeFile: string,
  composeYaml: string,
  rootDir: string,
  reader: ComposeIncludeReader
): Promise<{ files: string[] } | { error: string }> {
  let document: unknown;
  try {
    document = parseYaml(composeYaml);
  } catch {
    return { files: [] };
  }
  if ((document as { include?: unknown } | null)?.include == null) return { files: [] };

  const realRoot = await reader.realpath(rootDir);
  if (!realRoot) return { error: `Could not resolve the project's root directory (${rootDir})` };
  const inside = (file: string, dir: string) => file === dir || file.startsWith(`${dir}/`);
  const shown = (file: string) => path.posix.relative(rootDir, file) || '.';
  const files: string[] = [];

  /** Where `value`, named in `where`, points from each base directory, or why it is refused */
  const locate = async (value: string, bases: string[], where: string): Promise<string[] | string> => {
    if (value.includes('$')) {
      return `${where} includes "${value}": variables are not supported in include paths — name the file`;
    }
    if (REMOTE_INCLUDE.test(value)) {
      return `${where} includes "${value}": remote includes are not supported — include a file from the repository`;
    }
    const targets = [...new Set(bases.map((base) => path.posix.resolve(base, value)))];
    for (const target of targets) {
      const real = inside(target, rootDir) ? await reader.realpath(target) : null;
      if (!inside(target, rootDir) || (real !== null && !inside(real, realRoot))) {
        return `${where} includes "${value}", which is outside the project's root directory. Included files must be in the repository, under the root directory.`;
      }
    }
    return targets;
  };

  const visit = async (file: string, yaml: string, bases: string[], chain: string[]): Promise<string | null> => {
    const where = shown(file);
    let parsed: unknown;
    try {
      parsed = parseYaml(yaml);
    } catch (err) {
      return `${where} is not valid YAML: ${err instanceof Error ? err.message : String(err)}`;
    }
    const include = (parsed as { include?: unknown } | null)?.include;
    if (include == null) return null;
    const entries = includeEntries(include, where);
    if (!Array.isArray(entries)) return entries.error;

    for (const entry of entries) {
      for (const envFile of entry.envFiles) {
        if (envFile === '/dev/null') continue;
        const located = await locate(envFile, bases, where);
        if (typeof located === 'string') return located;
      }
      let projectDirs: string[] | null = null;
      if (entry.projectDirectory !== null) {
        const located = await locate(entry.projectDirectory, bases, where);
        if (typeof located === 'string') return located;
        projectDirs = located;
      }
      // The first path is the included file, the rest override it; all share its project directory
      for (const [index, value] of entry.paths.entries()) {
        const located = await locate(value, bases, where);
        if (typeof located === 'string') return located;
        if (index === 0 && !projectDirs) projectDirs = located.map((target) => path.posix.dirname(target));
        for (const target of located) {
          if (chain.includes(target)) return `Include cycle: ${[...chain, target].map(shown).join(' → ')}`;
          if (files.includes(target)) continue;
          if (files.length >= MAX_INCLUDED_FILES) return `More than ${MAX_INCLUDED_FILES} included compose files`;
          const content = await reader.read(target);
          if (content === null) return `${where} includes "${value}", but there is no such file`;
          files.push(target);
          const nestedBases = [...new Set([...(projectDirs ?? []), path.posix.dirname(target)])];
          const problem = await visit(target, content, nestedBases, [...chain, target]);
          if (problem) return problem;
        }
      }
    }
    return null;
  };

  const problem = await visit(composeFile, composeYaml, [path.posix.dirname(composeFile)], [composeFile]);
  return problem ? { error: problem } : { files };
}
