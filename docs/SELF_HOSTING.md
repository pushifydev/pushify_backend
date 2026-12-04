# Self-Hosting Pushify

Run the whole Pushify platform — dashboard, API, deploy worker, Postgres and Redis — on your own
machine with Docker. One command:

```bash
curl -fsSL https://raw.githubusercontent.com/pushifydev/pushify_backend/master/selfhost/install.sh | bash
```

When it finishes, open `http://<your-server>:3000`, create your account, and you have your own
Pushify.

## Requirements

- Linux server (2 GB RAM minimum, 4 GB recommended), or macOS for local evaluation
- Docker Engine 24+ with the Compose v2 plugin
- `git`, `curl`, `openssl` (present on virtually every distro)
- `rclone`, only for keeping backups off the machine — the control-plane backup script and
  `DB_BACKUP_RCLONE_REMOTE` both use it

## What the installer does

1. Clones `pushify_backend` and `pushify_frontend` into `./pushify/` (override with `PUSHIFY_DIR`).
2. Generates `.env` with random secrets (`JWT_SECRET`, `ENCRYPTION_KEY`, DB password) and your
   server's public address.
3. Builds the Docker images and starts the stack:

| Service | Image | Role |
|---|---|---|
| `frontend` | Next.js standalone | Dashboard on port **3000** |
| `api` | Node 22 | REST API + WebSockets on port **4000** |
| `worker` | same image | Builds & deploys, metrics, backups, notifications |
| `migrate` | same image | One-shot schema migration on every start |
| `postgres` | postgres:16 | Platform database (persistent volume `pgdata`) |
| `redis` | redis:7 | Queues, rate limits, cache (volume `redisdata`) |

Re-running the installer updates the code and rebuilds; your `.env` and data volumes are kept.

## How deploys work when self-hosted

The control plane runs in containers and deliberately has **no access to the host's Docker or
nginx**. Applications deploy to **servers you attach over SSH** — exactly how Pushify Cloud
works:

1. Dashboard → **Servers → Add existing server** (BYOS).
2. Enter the server's IP + root SSH credentials. **This can be the same machine** the control
   plane runs on, or any other VPS.
3. Pushify installs Docker + nginx on it automatically and runs all builds, containers, vhosts
   and SSL certificates there.

This keeps untrusted app builds isolated from the platform itself — one server or many, same
model.

### Private registries and image deploys

**Settings → Private registries** stores a login per registry for the organization (`ghcr.io`,
`registry.gitlab.com`, a self-hosted `registry.example.com:5000` — host only, no scheme). Before
each build and pull the deploy signs in on the server with them, into a directory it deletes
afterwards, so a Dockerfile can `FROM` a private base image. The token is write-only: it can be
replaced but never read back.

A project can also deploy its repository as a **Docker Compose stack**: put the compose file's
path in project settings → *Docker Compose file*. The stack comes up from the checkout, so
`build:` contexts work as they do locally. Only the served service is published on the host (nginx
proxies it); the other services keep talking to each other by name inside the stack, and their own
`ports:` are not published — a compose file that maps `5432:5432` would otherwise put the database
on the internet. The field is empty by default and a compose file is never picked up on its own.

A compose file may split the stack with a top-level `include:` (a single file, a `path:` list with
overrides, nested includes, `env_file:` and `project_directory:`), on production, staging and PR
preview deploys alike. The deploy merges the tree with `docker compose config` first, so services
from included files can be the served one and get the same port rewrite and shared-runner checks.
Every path an include names must stay inside the project's root directory (symlinks included);
remote includes (`oci://`, git URLs) and paths with `${VARIABLES}` are refused with the file that
names them. Include needs Docker Compose 2.20 or newer on the server.

A project can also deploy a **ready image** instead of a repository: put the reference in project
settings → *Docker image* (`ghcr.io/acme/api:1.4`) and every deploy pulls that reference again —
moving the tag and redeploying ships the new image. Such a project needs a server; the no-server
fallback cannot do it.

### Database backups off the server

A database backup is written to `/opt/pushify/backups` on the server the database runs on. That
copy survives a dropped table and nothing else: lose the disk, the server or the provider account
and the backups go with it, which is the case people keep backups for.

Set `DB_BACKUP_RCLONE_REMOTE` (an rclone remote — S3, R2, B2, a Hetzner Storage Box over sftp, or
an rclone `crypt` remote over any of them, which encrypts the dumps before they leave) and every
dump is streamed off the server after it is written. The stream goes through the control plane,
which is where the storage credentials stay — putting them on customer servers would mean one
compromised box could read, or delete, every other customer's backups.

A restore looks for the dump on the server first and falls back to the off-site copy, so a
database can be restored onto a server that has never seen the file — exercised by the e2e, which
deletes the local dump before restoring. How often a backup is taken is per database (project
settings → the database's backup panel), from hourly to weekly. `DB_BACKUP_REMOTE_KEEP_DAYS`
(30 by default) prunes the remote copies; deleting a database removes its off-site copies too.
rclone must be installed on the control plane — the same binary the control-plane backup script
uses.

### Single sign-on

**Settings → Single sign-on** connects the organization's own identity provider over OpenID
Connect (Okta, Entra ID, Google Workspace, Auth0, Keycloak). Enter the issuer, the client id and
secret, and the email domains the provider signs in; the page shows the redirect URI to paste at
the provider. Turning on *Require single sign-on* stops passwords, GitHub and Google from working
for those domains, so disabling someone at the provider is enough to lock them out. Two-factor
authentication still applies on top.

The redirect URI is derived from `API_BASE_URL` (falling back to `FRONTEND_URL`), so set that to
the address the dashboard actually reaches before configuring a connection.

### Traffic analytics and visitor IPs

Traffic analytics stores **no visitor IP addresses**, so there is no IP-retention setting
(full / anonymized / none). What is stored in the Pushify database (`project_traffic_hourly`) is
one row per app per hour with totals only: request count, 4xx, 5xx and bytes sent — no IPs,
paths or user agents.

How it works on each server: Nginx writes a per-app access log
(`/var/log/nginx/pushify-traffic/<projectId>.log`, standard `combined` format, which does contain
the client IP). Once an hour the worker rotates the file, aggregates it **on the server** with awk
into the hourly totals above, and deletes the raw file after the totals are stored. Only the
totals cross the SSH connection; a raw file lives on the server for roughly an hour (longer only
if collection fails and is retried). Hourly rows are kept for 14 days.

Not part of traffic analytics: Nginx's own `/var/log/nginx/access.log` on each server, which is
standard Nginx behaviour and is handled by the server's own log rotation. Set
`TRAFFIC_ANALYTICS_ENABLED=false` to stop writing and collecting the per-app logs entirely, or turn
analytics off for a single project in its settings.

## Configuration

Everything lives in `pushify/.env`. Required values are generated for you; optional integrations
(all disabled until set — see `selfhost/.env.example` and `pushify_backend/.env.example` for the
full catalog):

- `GMAIL_USER` / `GMAIL_APP_PASSWORD` — email notifications & verification mails
- `GITHUB_CLIENT_ID` / `GITHUB_CLIENT_SECRET` / `GITHUB_CALLBACK_URL` — GitHub sign-in (and repo
  access when no GitHub App is configured)
- `GITHUB_APP_ID` / `GITHUB_APP_SLUG` / `GITHUB_APP_PRIVATE_KEY` / `GITHUB_APP_WEBHOOK_SECRET` —
  the GitHub App used for repository access (see below)
- `HETZNER_API_TOKEN` — one-click managed server provisioning (BYOS works without it)
- `ANTHROPIC_API_KEY` — the AI assistant

Apply changes with `docker compose up -d`. **Exception:** `PUSHIFY_API_URL` is baked into the
dashboard at build time — after changing it run `docker compose build frontend && docker compose up -d`.

### GitHub App (recommended for repository access)

Without an App, Pushify clones with the OAuth token of whoever owns the organisation — which
means the `repo` scope over **every** repository that person can reach, and deploys that stop
working the day they leave or revoke the grant. A GitHub App fixes both: access belongs to the
GitHub account, is limited to the repositories you pick, and is never stored as a long-lived
token.

Create one at **Settings → Developer settings → GitHub Apps → New GitHub App**:

| Field | Value |
| --- | --- |
| Homepage URL | your `PUSHIFY_FRONTEND_URL` |
| Callback URL | `<PUSHIFY_FRONTEND_URL>/auth/github/app-setup` |
| Setup URL | `<PUSHIFY_FRONTEND_URL>/auth/github/app-setup` (tick *Redirect on update*) |
| Webhook URL | `<PUSHIFY_API_URL>/api/v1/webhooks/github/app` |
| Webhook secret | any random string — put the same value in `GITHUB_APP_WEBHOOK_SECRET` |

Repository permissions: **Contents** read-only, **Metadata** read-only, **Pull requests**
read & write (PR comments), **Commit statuses** read & write.
Subscribe to events: **Push**, **Pull request**.

Then generate a private key, convert it (GitHub hands out PKCS#1, Node needs PKCS#8):

```bash
openssl pkcs8 -topk8 -inform PEM -outform PEM -nocrypt -in app.pem -out app.pkcs8.pem
```

Put the App id, the app slug from its URL, the contents of `app.pkcs8.pem` and the webhook secret
into `.env`, then `docker compose up -d`. Existing OAuth-connected projects keep deploying exactly
as before — the App is used only where an installation covers the repository.

### Custom domain + HTTPS for the dashboard

Put your own reverse proxy (nginx, Caddy, Traefik) in front of ports 3000/4000, set
`PUSHIFY_FRONTEND_URL` / `PUSHIFY_API_URL` to the public `https://` URLs, set
`TRUSTED_PROXY_HOPS=1`, then rebuild the frontend as above.

### Keep the dashboard and API off the public internet

`ADMIN_ALLOWED_CIDRS` limits the API to the networks you list: comma-separated IPv4/IPv6 CIDRs
or single addresses. Every call the dashboard makes, the CLI, API keys, the admin panel and
WebSockets then answer `403` (`IP_NOT_ALLOWED`) to any other address. Unset or empty (the
default) changes nothing.

These stay open to everyone, because they are called from outside your network by design:

| Path | Called by |
|---|---|
| `/api/v1/webhooks/*` | GitHub, GitLab, the GitHub App and Stripe (each checked by its signature) |
| `/api/v1/wake/*` | visitors of a sleeping app, forwarded by nginx on your servers |
| `/api/v1/health`, `/api/v1/health/*` | the compose healthcheck and uptime monitors |

Your deployed apps are not affected: nginx on the deploy servers serves them, not the API.

Example: only devices on your tailnet. Tailscale gives them addresses from `100.64.0.0/10`
(and `fd7a:115c:a1e0::/48` for IPv6).

```bash
# pushify/.env
ADMIN_ALLOWED_CIDRS=100.64.0.0/10,fd7a:115c:a1e0::/48
```

Then `docker compose up -d`. An entry that is not an address or CIDR stops the API from
starting (`docker compose logs api` names it) instead of leaving it open.

The check uses the address the API sees, so your browser has to reach the API **over
Tailscale**. Webhooks, on the other hand, need `PUSHIFY_API_URL` to be reachable from the
internet. One hostname covers both: it resolves to the server's public IP on the internet and to
its tailnet IP (`tailscale ip -4`) on your own devices, through an `/etc/hosts` entry or a
split-DNS nameserver. If `PUSHIFY_API_URL` is the tailnet address instead, everything works
except incoming webhooks.

**Behind a reverse proxy** the API sees the proxy, not you. Set `ADMIN_TRUSTED_PROXY_CIDRS` to
the address the proxy connects from (a refused request logs it as `socketIp` in
`docker compose logs api`, e.g. `172.18.0.1` for nginx or Caddy on the host). The proxy must
append to `X-Forwarded-For` (nginx: `proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;`;
Caddy does it by default). The header is believed only when one of those addresses connects;
`TRUSTED_PROXY_HOPS` does not count for this check, because a client reaching port 4000
directly could send its own header. Trust the proxy and nothing else, since whatever connects
from a trusted address can name any client. Also publish the API on loopback only
(`PUSHIFY_API_PORT=127.0.0.1:4000`), so no one can go around the proxy.

The dashboard page itself (port 3000) is served by the `frontend` container, not the API.
Outside the list it still loads, but every call it makes to the API is refused. To hide the
page too, publish it on the tailnet address only: `PUSHIFY_FRONTEND_PORT=100.x.y.z:3000`
(Tailscale has to be up before Docker starts the stack).

## Operations

```bash
cd pushify
docker compose ps                  # status
docker compose logs -f api worker  # live logs
docker compose down                # stop (data volumes survive)
docker compose exec postgres pg_dump -U pushify pushify > backup.sql   # DB backup
```

**Automate it.** `scripts/backup-control-plane.sh` dumps the control-plane database nightly,
checks the dump (size, gzip integrity, pg_dump's completion marker), keeps 14 days locally
and — with `BACKUP_RCLONE_REMOTE` (any rclone remote) — copies every dump off the machine,
lists it back, and prunes copies older than `BACKUP_REMOTE_KEEP_DAYS` (30) there. Any failure
exits non-zero; `BACKUP_HEARTBEAT_URL` is pinged on success and at `<url>/fail` on failure
(healthchecks.io, Uptime Kuma push monitors), so a backup that stops running gets noticed.
A backup on the same disk is not a backup.

Off-site to a Hetzner Storage Box, encrypted before it leaves the machine (the dump holds
user emails and password hashes):

```bash
# 1. rclone, and an SSH key for the Storage Box (enable SSH in its settings; port 23)
curl -fsSL https://rclone.org/install.sh | sudo bash
ssh-keygen -t ed25519 -N '' -f /root/.ssh/storagebox
cat /root/.ssh/storagebox.pub | ssh -p 23 uXXXXXX@uXXXXXX.your-storagebox.de install-ssh-key

# 2. the Storage Box, and an encrypting remote on top of it
rclone config create storagebox sftp host=uXXXXXX.your-storagebox.de user=uXXXXXX port=23 key_file=/root/.ssh/storagebox
rclone mkdir storagebox:pushify-backups
openssl rand -base64 32 > /root/offsite-crypt-password.txt
rclone config create offsite crypt remote=storagebox:pushify-backups \
  password="$(cat /root/offsite-crypt-password.txt)" --obscure
# → store /root/offsite-crypt-password.txt in your password manager, then delete it:
#   without it the off-site copies cannot be read.

# 3. try it, then schedule it
BACKUP_RCLONE_REMOTE=offsite: /opt/pushify/pushify_backend/scripts/backup-control-plane.sh
rclone ls offsite:
```

```bash
15 3 * * * BACKUP_RCLONE_REMOTE=offsite: BACKUP_HEARTBEAT_URL=https://hc-ping.com/<uuid> /opt/pushify/pushify_backend/scripts/backup-control-plane.sh >> /var/log/pushify-backup.log 2>&1
```

The heartbeat also catches a backup that stops running at all. To get an email from the platform
itself when a run fails (to `ADMIN_NOTIFY_EMAILS`, through the Gmail settings in `.env`), pipe the
end of the log into `notify:admin` from the backend directory:

```bash
15 3 * * * cd /opt/pushify/pushify_backend && { BACKUP_RCLONE_REMOTE=offsite: ./scripts/backup-control-plane.sh >> /var/log/pushify-backup.log 2>&1 || tail -n 40 /var/log/pushify-backup.log | npm run --silent notify:admin -- "Control-plane backup failed"; }
```

Restore: `rclone copy offsite:pushify-control-plane-<stamp>.sql.gz .` then
`gunzip -c pushify-control-plane-<stamp>.sql.gz | psql "$DATABASE_URL"` into an empty database.
Secrets in it are encrypted with the backend's `ENCRYPTION_KEY` — keep the backend `.env` in
your password manager too, or the restored platform can't read them.

**Update:** only the latest version gets security fixes ([SECURITY.md](../SECURITY.md)). Back up
first (above), then from the install directory:

```bash
./pushify_backend/selfhost/update.sh --dry-run   # installed vs. latest version, releases in between ([security] = has a Security section)
./pushify_backend/selfhost/update.sh             # asks, then fast-forwards both checkouts and runs docker compose up -d --build
```

`--yes` skips the question (for cron or no terminal). A MAJOR version jump stops until you re-run
with `--allow-major`. Running it again when nothing changed does nothing. Migrations run
automatically on start. `.env` and the data volumes are kept.

After `docker compose up` the script checks the stack: the API has to answer its readiness check
(`/api/v1/health/ready`, which needs the database) from inside its container, and the `worker` and
`frontend` containers have to be running. It retries for up to `PUSHIFY_HEALTH_TIMEOUT` seconds
(120 by default). When the build or the check fails, the script exits with status 1, prints the
commits that ran before and does not record the update, so the next run builds and checks again.
It never rolls back by itself; see [Rolling back an update](#rolling-back-an-update).
Re-running the installer still works too, but it shows no versions, has no dry run and does not
remind you to back up. An install older than the script doesn't have it yet, so run it from GitHub
once, in the install directory:
`curl -fsSL https://raw.githubusercontent.com/pushifydev/pushify_backend/master/selfhost/update.sh | bash -s -- --dry-run`.

To see whether an update is due without logging in to the host, a platform admin can call
`GET /api/v1/admin/platform/version`. It compares the running version with the latest GitHub
release (checked at most every 6 hours) and sets `securityRelease: true` when a release you are
missing is a security release. `PUSHIFY_DISABLE_UPDATE_CHECK=true` in `.env` turns that check off,
and then the API never contacts GitHub. The update itself is always done with the script above.

### Rolling back an update

If the new version does not work (the health check failed, or something broke later), go back to
the version that ran before. Nothing is rolled back automatically: the new version may already have
migrated the database, and only the backup you took before updating can undo that.

1. Find the commits that ran before. `update.sh` prints them when it finishes or fails
   (`Ran before this update: backend <sha>, frontend <sha>`); a re-run after a failed update
   prints the last update that passed. When it says `unknown`,
   `git -C pushify_backend rev-parse 'HEAD@{1}'` (and the same for `pushify_frontend`) gives the
   commit before the last update.
2. From the install directory, stop the containers that use the database, put the code and the
   compose file back, restore the backup into an empty database and start the stack:

   ```bash
   cd pushify
   docker compose stop frontend api worker
   git -C pushify_backend reset --hard <backend-sha>
   git -C pushify_frontend reset --hard <frontend-sha>
   cp -f pushify_backend/selfhost/docker-compose.yml ./docker-compose.yml
   docker compose exec -T postgres dropdb -U pushify --force pushify
   docker compose exec -T postgres createdb -U pushify pushify
   gunzip -c pushify-backup-<stamp>.sql.gz | docker compose exec -T postgres psql -U pushify -d pushify -q -v ON_ERROR_STOP=1
   docker compose up -d --build
   ```

3. Check it:
   `docker compose ps && docker compose exec -T api curl -fsS http://localhost:4000/api/v1/health/ready`.

Whatever was written to the platform database after the backup is lost. Keep `.env` as it is:
secrets in the backup are encrypted with its `ENCRYPTION_KEY`. The next `update.sh` run offers the
same version again, so wait for the release that fixes it (CHANGELOG.md) and report the problem —
privately, as described in [SECURITY.md](../SECURITY.md), if it is a security problem.

## Troubleshooting

- **API unhealthy on first boot** — usually a migration still running or a bad `.env` value:
  `docker compose logs migrate api`.
- **Dashboard can't reach the API** — `PUSHIFY_API_URL` must be reachable *from the browser*
  (server IP or domain, not `localhost`, unless you're on the same machine). Rebuild the
  frontend after fixing.
- **Deploy fails with "Docker is not available on this machine"** — the project has no deploy
  server attached; add one (see *How deploys work*).
- **Emails not sending** — `GMAIL_USER`/`GMAIL_APP_PASSWORD` unset; notifications are skipped
  silently until configured.
