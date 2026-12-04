import path from 'path';
import type { SSHClient } from '../utils/ssh';
import type { servers } from '../db/schema/servers';
import { getOrAssignPort } from './port-manager';
import { shSingleQuote } from './shell';
import { checkComposeFile } from '../lib/host-access-guard';
import { COMPOSE_FILENAMES, composeIncludes, planCompose, renderDeployableCompose } from '../lib/compose-project';
import { dockerConfigPrefix } from '../lib/registry';
import {
  composeBuildInputsHash,
  decideComposeBuild,
  type ComposeBuildBaseline,
} from '../lib/compose-build-cache';
import {
  composePullArgs,
  normalizeComposePullPolicy,
  pulledImages,
  type ComposePullPolicy,
} from '../lib/compose-pull';
import type { DeploymentBuildMetadata } from '../db/schema/deployments';
import { env } from '../config/env';

/**
 * Deploy a repository as a Docker Compose stack — the customer's own compose file, from their
 * own checkout, so `build:` contexts and config files beside it work the way they do locally.
 *
 * The marketplace's compose deploys (in `remote-deployment.ts`) run files we wrote and ship.
 * This one does not, so two things are decided here rather than trusted: what the stack may
 * take from the host (`lib/host-access-guard.ts`) and which ports reach it
 * (`lib/compose-project.ts` — only the public service is published, through nginx).
 */

export interface ComposeDeployOptions {
  server: typeof servers.$inferSelect;
  projectId: string;
  projectSlug: string;
  /** `<slug>` or `<slug>-staging` — the compose project name */
  deploySlug: string;
  projectDir: string;
  /** The checkout, at the project's root directory */
  workDir: string;
  /** Absolute path of the compose file on the server */
  composeFile: string;
  service: string | null;
  port: number | null;
  envVars: Record<string, string>;
  sharedHost: boolean;
  /** This deploy's private-registry logins, for images and `build:` steps in the stack */
  dockerConfig: string | null;
  /** The commit this deploy is for (the deployment row's commitHash) */
  commitHash: string | null;
  /** Build even when the build inputs are unchanged */
  forceBuild: boolean;
  /** The previous deploy of the same stack, to skip the build when nothing it reads changed */
  previous: ComposeBuildBaseline | null;
  /** Pull every image each deploy (`always`, the default) or only those not on the server */
  pullPolicy?: ComposePullPolicy;
  onProgress: (message: string) => void;
}

export interface ComposeDeployResult {
  success: true;
  deploymentUrl: string;
  containerPort: number;
  /** Recorded on the deployment row for the next deploy's build decision */
  buildMetadata: DeploymentBuildMetadata;
}

/**
 * The compose file to deploy. An explicit path is taken as given (relative to the project's root
 * directory); otherwise the usual names are tried in the order `docker compose` tries them.
 */
export async function findComposeFile(
  ssh: SSHClient,
  workDir: string,
  configured?: string | null
): Promise<string | null> {
  const candidates = configured?.trim()
    ? [path.posix.normalize(path.posix.join(workDir, configured.trim()))]
    : COMPOSE_FILENAMES.map((name) => path.posix.join(workDir, name));

  for (const candidate of candidates) {
    // A configured path must stay inside the checkout — `../../etc/passwd` is not a compose file
    if (!candidate.startsWith(`${workDir}/`) && candidate !== workDir) continue;
    if (await ssh.fileExists(candidate)) return candidate;
  }
  return null;
}

export async function deployComposeFromRepo(
  ssh: SSHClient,
  options: ComposeDeployOptions
): Promise<ComposeDeployResult> {
  const {
    server,
    projectId,
    projectSlug,
    deploySlug,
    projectDir,
    workDir,
    composeFile,
    envVars,
    sharedHost,
    dockerConfig,
    commitHash,
    forceBuild,
    previous,
    onProgress,
  } = options;

  const stackName = `pushify-${deploySlug}`;
  const composeDir = path.posix.dirname(composeFile);
  onProgress(`📦 Deploying ${path.posix.relative(workDir, composeFile) || 'the compose file'} as stack ${stackName}`);

  const composeCheck = await ssh.exec('docker compose version 2>&1');
  if (!composeCheck.stdout.includes('Docker Compose')) {
    throw new Error('The Docker Compose plugin is not installed on the server');
  }

  const read = await ssh.exec(`cat ${shSingleQuote(composeFile)}`);
  if (read.code !== 0) throw new Error(`Could not read the compose file: ${read.stderr.trim()}`);
  const composeYaml = read.stdout;

  // The project's environment variables, for ${VAR} in the compose file and for the containers.
  // A committed .env is read first, so the file keeps working the way it does locally, and the
  // project's own variables win over it.
  const envFile = path.posix.join(composeDir, '.env.pushify');
  const envContent = Object.entries(envVars)
    .map(([key, value]) => `${key}=${String(value).replace(/\n/g, '\\n')}`)
    .join('\n');
  await ssh.uploadFile(`${envContent}\n`, envFile);
  const repoEnv = path.posix.join(composeDir, '.env');
  const envFileFlags = ((await ssh.fileExists(repoEnv)) ? [repoEnv, envFile] : [envFile])
    .map((file) => `--env-file ${shSingleQuote(file)}`)
    .join(' ');

  // A top-level `include:` pulls in other compose files, which the checks below would not see.
  // The included files are checked first (inside the root directory, in the repository, named
  // without variables), then compose merges the tree into one file — with the project's
  // variables and each include's env_file — and everything below reads that. A file without
  // includes is used as it is.
  const stackYaml = await mergeComposeIncludes(ssh, {
    composeFile,
    composeYaml,
    workDir,
    stackName,
    envFileFlags,
    onProgress,
  });

  // What may it take from the host? On a shared runner: the project's own directory and nothing
  // else. That is the project directory, not the checkout inside it — the checkout is wiped and
  // cloned again every deploy, so anything bind-mounted from it would lose its data. A stack
  // that wants a host path for state should use /opt/pushify/apps/<slug>/… (or a named volume).
  const hostProblem = checkComposeFile(stackYaml, { sharedHost, projectDir });
  if (hostProblem) throw new Error(`Refusing to deploy: ${hostProblem}`);

  // Which service does the world reach, and on which port?
  const planned = planCompose(stackYaml, { service: options.service, port: options.port });
  if ('error' in planned) throw new Error(`Refusing to deploy: ${planned.error}`);
  const plan = planned.plan;
  onProgress(`🎯 Serving service "${plan.service}" on container port ${plan.containerPort}`);

  // A stable host port, so the URL and the firewall rule survive redeploys
  const { port: hostPort, isNew } = await getOrAssignPort(ssh, deploySlug, {
    range: { min: 5000, max: 5999 },
  });
  onProgress(`📌 ${isNew ? 'Assigned' : 'Reusing'} host port ${hostPort} → ${plan.service}:${plan.containerPort}`);

  // What is deployed is a rewritten copy of their file, beside it so relative `build:` contexts
  // still resolve: the public service on the host port nginx proxies, every other service
  // publishing nothing. An override file cannot do this — compose appends to `ports:` instead of
  // replacing it, so the original mapping would survive.
  const rendered = renderDeployableCompose(stackYaml, plan, {
    hostPort,
    bindAddress: sharedHost ? '127.0.0.1' : undefined,
  });
  const deployablePath = path.posix.join(composeDir, 'docker-compose.pushify.yml');
  await ssh.uploadFile(rendered.yaml, deployablePath);
  if (rendered.dropped.length > 0) {
    onProgress(
      `🔒 Not publishing ports for ${rendered.dropped.join(', ')} — they are reachable inside the stack by name`
    );
  }

  // DOCKER_CONFIG carries the organization's registry logins, so a stack can use private images
  // and `build:` steps with a private base image.
  const compose = (args: string) =>
    `cd ${shSingleQuote(composeDir)} && ${dockerConfigPrefix(dockerConfig)}docker compose ${envFileFlags} ` +
    `-f ${shSingleQuote(deployablePath)} -p ${shSingleQuote(stackName)} ${args}`;

  // Pull and build while the previous stack is still serving: a broken `build:` step must fail
  // the deploy before anything that is live is taken down (otherwise nginx answers 502 until
  // the next good deploy). Neither step needs the ports the running stack holds. The pull runs
  // before the build decision, so with `always` a moving tag is updated even when the build is
  // skipped (and a new image ID makes it build).
  const pullPolicy = normalizeComposePullPolicy(options.pullPolicy);
  onProgress(`⬇️ Pulling images (pull policy: ${pullPolicy})...`);
  const imageNames = await stackImageNames(ssh, compose);
  const idsBeforePull = imageNames ? await imageIdsByName(ssh, imageNames) : null;
  const pull = await ssh.exec(`${compose(composePullArgs(pullPolicy))} 2>&1`);
  if (pull.code !== 0) onProgress('⚠️ Some images could not be pulled; they will be built or already exist');
  const idsAfterPull = imageNames && idsBeforePull ? await imageIdsByName(ssh, imageNames) : null;
  if (idsBeforePull && idsAfterPull) {
    const pulled = pulledImages(idsBeforePull, idsAfterPull);
    if (pulled.length > 0) {
      onProgress(
        `⬇️ Pulled ${pulled.length} image(s): ${pulled.map(({ image, change }) => `${image} (${change})`).join(', ')}`
      );
    } else if (pull.code === 0) {
      onProgress(
        pullPolicy === 'missing'
          ? '✅ Nothing pulled: the images already on the server are kept (pull policy: missing)'
          : '✅ Images are up to date, nothing new pulled'
      );
    }
  }

  // Build only when something the build reads may have changed (lib/compose-build-cache.ts): a
  // redeploy that changed only runtime variables or replicas starts the images it already has.
  const head = await ssh.exec(`git -C ${shSingleQuote(workDir)} rev-parse HEAD 2>/dev/null`);
  const resolvedConfig = await ssh.exec(`${compose('config')} 2>/dev/null`);
  const inputsHash =
    head.code === 0 && resolvedConfig.code === 0
      ? composeBuildInputsHash(
          { head: head.stdout, composeYaml, resolvedConfig: resolvedConfig.stdout },
          env.ENCRYPTION_KEY
        )
      : null;
  const imagesBefore = !forceBuild && previous ? await stackImages(ssh, compose) : null;
  const decision = decideComposeBuild({ forceBuild, commitHash, inputsHash, images: imagesBefore, previous });

  let images: Record<string, string> | null;
  if (decision.build) {
    onProgress(`🔨 Building images (${decision.reason})...`);
    const build = await ssh.exec(`${compose('build')} 2>&1`);
    if (build.code !== 0) {
      const buildOutput = `${build.stdout}\n${build.stderr}`;
      throw new Error(
        `Docker build failed for the compose stack; the previous stack (if any) keeps serving:\n${buildOutput.slice(-1200)}`
      );
    }
    images = await stackImages(ssh, compose);
  } else {
    onProgress('⏭️ Build inputs unchanged, build skipped — starting the images already on the server');
    images = imagesBefore;
  }

  // A previous stack of this project, if any — its containers hold the ports
  onProgress('🛑 Stopping the previous stack (if any)...');
  await ssh.exec(`${compose('down --remove-orphans')} 2>&1 || true`);

  const { openFirewallPort } = await import('./remote-deployment');
  if (!sharedHost) await openFirewallPort(ssh, hostPort, onProgress);

  onProgress('🚀 Starting the stack...');
  // Images were built (or found unchanged) above; `up` only starts them, so nothing can fail to
  // build after `down`.
  const up = await ssh.exec(`${compose('up -d --remove-orphans')} 2>&1`);
  const upOutput = `${up.stdout}\n${up.stderr}`;
  if (up.code !== 0) {
    throw new Error(`Docker Compose could not start the stack:\n${upOutput.slice(-1200)}`);
  }

  const running = await ssh.exec(`${compose('ps -q')} 2>&1`);
  const containers = running.stdout.trim().split('\n').filter(Boolean);
  if (containers.length === 0) {
    throw new Error(`No container is running after compose up. On the server: ${compose('logs --tail 50')}`);
  }
  onProgress(`✅ ${containers.length} container(s) running`);

  // A stack runs the processes its own file declares. Pushify's Workers and Scheduled tasks
  // drive a single app container, so they do not apply here — say so rather than quietly
  // doing nothing with what the project configured.
  await warnAboutUnusedProcesses(projectId, onProgress);

  const { setupNginxAndDomain } = await import('./remote-deployment');
  const deploymentUrl = await setupNginxAndDomain(ssh, server, projectId, projectSlug, hostPort, onProgress);

  const buildMetadata: DeploymentBuildMetadata = {
    ...(forceBuild ? { forceBuild: true } : {}),
    composeBuildSkipped: !decision.build,
    // Without both, the next deploy of this stack builds
    ...(inputsHash && images ? { composeInputsHash: inputsHash, composeImages: images } : {}),
  };
  return { success: true, deploymentUrl, containerPort: hostPort, buildMetadata };
}

/**
 * The compose file as one document: the customer's own when it includes nothing, otherwise the
 * whole include tree merged by `docker compose config` (after `composeIncludes` has checked every
 * file it names). The merge runs with the same project name and env files as the deploy, so
 * resource names and `${VAR}` values are what `up` would have used.
 */
async function mergeComposeIncludes(
  ssh: SSHClient,
  options: {
    composeFile: string;
    composeYaml: string;
    workDir: string;
    stackName: string;
    envFileFlags: string;
    onProgress: (message: string) => void;
  }
): Promise<string> {
  const { composeFile, composeYaml, workDir, stackName, envFileFlags, onProgress } = options;

  const included = await composeIncludes(composeFile, composeYaml, workDir, {
    realpath: async (file) => {
      const result = await ssh.exec(`realpath -m -- ${shSingleQuote(file)}`);
      const real = result.stdout.trim();
      return result.code === 0 && real ? real : null;
    },
    read: async (file) => {
      const result = await ssh.exec(`cat -- ${shSingleQuote(file)}`);
      return result.code === 0 ? result.stdout : null;
    },
  });
  if ('error' in included) throw new Error(`Refusing to deploy: ${included.error}`);
  if (included.files.length === 0) return composeYaml;

  onProgress(
    `📎 Merging ${included.files.length} included compose file(s): ${included.files
      .map((file) => path.posix.relative(workDir, file))
      .join(', ')}`
  );
  const merged = await ssh.exec(
    `cd ${shSingleQuote(path.posix.dirname(composeFile))} && docker compose ${envFileFlags} ` +
      `-f ${shSingleQuote(composeFile)} -p ${shSingleQuote(stackName)} config`
  );
  if (merged.code !== 0) {
    const output = (merged.stderr.trim() || merged.stdout.trim()).slice(-1200);
    throw new Error(`Docker Compose could not merge the included compose files:\n${output}`);
  }
  return merged.stdout;
}

/**
 * Image name → image ID for every image the stack runs (`docker compose config --images`), or
 * null when one of them is not on the server or the list cannot be read.
 */
async function stackImages(
  ssh: SSHClient,
  compose: (args: string) => string
): Promise<Record<string, string> | null> {
  const names = await stackImageNames(ssh, compose);
  if (!names) return null;

  // One ID per name, in the order given; a missing image makes the command fail
  const inspect = await ssh.exec(
    `docker image inspect --format '{{.Id}}' ${names.map((name) => shSingleQuote(name)).join(' ')} 2>/dev/null`
  );
  if (inspect.code !== 0) return null;
  const ids = inspect.stdout.split('\n').map((line) => line.trim()).filter(Boolean);
  if (ids.length !== names.length) return null;
  return Object.fromEntries(names.map((name, i) => [name, ids[i]]));
}

/** The image names of the stack's services, sorted (`docker compose config --images`), or null. */
async function stackImageNames(ssh: SSHClient, compose: (args: string) => string): Promise<string[] | null> {
  const listed = await ssh.exec(`${compose('config --images')} 2>/dev/null`);
  if (listed.code !== 0) return null;
  const names = [...new Set(listed.stdout.split('\n').map((line) => line.trim()).filter(Boolean))].sort();
  return names.length > 0 ? names : null;
}

/**
 * Image name → image ID, null for an image not on the server — one line per name, so a missing
 * image does not shift the others. Null when the answer cannot be read.
 */
async function imageIdsByName(ssh: SSHClient, names: string[]): Promise<Record<string, string | null> | null> {
  const inspect = await ssh.exec(
    `for image in ${names.map((name) => shSingleQuote(name)).join(' ')}; do ` +
      `docker image inspect --format '{{.Id}}' "$image" 2>/dev/null || echo -; done`
  );
  if (inspect.code !== 0) return null;
  const lines = inspect.stdout.split('\n').map((line) => line.trim()).filter(Boolean);
  if (lines.length !== names.length) return null;
  return Object.fromEntries(names.map((name, i) => [name, lines[i] === '-' ? null : lines[i]]));
}

/** Workers and cron jobs configured on a project that now deploys as a stack. */
async function warnAboutUnusedProcesses(projectId: string, onProgress: (message: string) => void): Promise<void> {
  try {
    const { db } = await import('../db');
    const { projectWorkers } = await import('../db/schema/project-workers');
    const { scheduledTasks } = await import('../db/schema/scheduled-tasks');
    const { eq } = await import('drizzle-orm');

    const [workers, tasks] = await Promise.all([
      db.select({ name: projectWorkers.name }).from(projectWorkers).where(eq(projectWorkers.projectId, projectId)),
      db.select({ name: scheduledTasks.name }).from(scheduledTasks).where(eq(scheduledTasks.projectId, projectId)),
    ]);
    if (workers.length > 0) {
      onProgress(
        `⚠️ ${workers.length} worker(s) configured in Pushify are not started for a compose stack — declare them as services in the compose file instead`
      );
    }
    if (tasks.length > 0) {
      onProgress(
        `⚠️ ${tasks.length} scheduled task(s) configured in Pushify do not run against a compose stack`
      );
    }
  } catch {
    // A warning is not worth failing a deploy over
  }
}
