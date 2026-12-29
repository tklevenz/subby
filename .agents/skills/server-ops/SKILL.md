---
name: server-ops
description: Operate the Subby Sync server - Docker image and self-hosting, the runtime lockfile, production backups and restore tests, monitoring, admin.js commands (grants, restored). Use when changing server dependencies, the Dockerfile or compose files, anything under apps/server/deploy, or when restoring, monitoring or granting Backup or Family on the production server.
---

# Server operations

## Docker / self-hosting (`apps/server/README.md`)
- `Dockerfile` builds from the repo root (`.dockerignore` keeps only the app's `package.json`).
- The runtime stage installs only the server's npm dependencies with `npm ci` from `apps/server/runtime/package-lock.json` (every transitive dependency pinned). After changing the server's dependencies, run `pnpm runtime-lock` in `apps/server` and commit both `runtime/` files; the Docker build fails while `runtime/package.json` doesn't match what pnpm resolved.
- Don't use `pnpm deploy`: drizzle-orm's optional peers, shared with the app in the lockfile, pull in React Native (over 1 GB).
- Both compose files rotate container logs (json-file, 5 × 10 MB).
- `docker-compose.yml` runs server + Postgres, with an optional `https` profile (Caddy, `DOMAIN`). Settings go in `docker.env.example` → `.env`.
  - With HTTPS, set `HTTP_BIND=127.0.0.1` so plain HTTP isn't reachable around Caddy.
  - The dev Postgres binds to 127.0.0.1 only.
- Self-hosting docs use `sync.example.com`; the hosted server is `sync.subby.baby`.
- Android Auto Backup includes shared preferences (minus SecureStore) and the automatic backup files (`files/backups/`), via our own rules in `apps/mobile/plugins/withAutoBackup.js` (expo-secure-store's are off). Photos and the database are never in Google backup; keep it that way if backup rules change.
- Verified locally: the full client flow against the container (pair, sync, photo, live).

## Production containers (`deploy/production/docker-compose.yml`)
- The compose network has IPv6 (`enable_ipv6`): without it, docker-proxy forwarded IPv6 clients from the gateway (172.18.0.1) and every IPv6 user shared one rate-limit bucket (found 2026-12-29). Check after network changes: an IPv6 connection must reach Caddy with its own address (`nsenter -t <caddy pid> -n ss -tn`).
- Hardened: `no-new-privileges` and a PID cap on all three; the server runs with no capabilities, a read-only root (only `/tmp`, a 16 MB tmpfs, is writable) and `mem_limit: 640m`; Caddy keeps only `NET_BIND_SERVICE`. A server feature that writes files needs a volume or tmpfs added here.
- `deploy.sh` runs remote commands with `pipefail`: a failed pre-deploy dump stops the deploy. Dumps are kept 3 deploys, at most 7 days.
- After editing `/opt/subby/.env` by hand: `docker compose up -d --dry-run` must say nothing changes. The running containers don't re-read it, so a slip (an `IMAGE_TAG` with an extra character, 2026-12-29) only shows at the next `up` or rollback.

## Admin commands (`node dist/admin.js …` inside the container; `src/admin.ts`)
- `restored`: run after restoring a backup (README "Restoring a backup"). Counts up every family's `restore_gen` and notes its seq, so phones resync.
- `status <family> | grant <family> backup|family | revoke-grants <family>`: purchases with `store: 'grant'` and no buyer, for our own family, support and press. No HTTP endpoint. Revoking works like a refund: devices over the lower limit get 48 hours of grace.
- `refund <GPA order number>`: refunds a Google Play order in full and ends what it unlocked (live payments: only for the order the user names). Use it instead of Play Console, whose refunds don't reach the server by themselves; for one already refunded there it only does the second half.
- A full test family for a device pass (never our own family): during the trial the limit is at least 10 whatever the tier, so move the trial into the past first (`update families set created_at = created_at - interval '15 days' where id = …` and the same for its `devices.added_at`), then `grant <family> backup` (limit 1). Revoke the grant afterwards.

## Production backups (`apps/server/deploy/production`, LAUNCH.md O2)
- `backup.sh` (nightly systemd timer on the server) streams `pg_dump -Fc | age` to the `S3_BACKUP_BUCKET` (daily/weekly/monthly prefixes, deleted by the bucket's lifecycle after 8/36/95 days; the script never deletes); the server only has the age public key.
- Two Hetzner projects, since a Hetzner key reaches every bucket of its project: A (`16685698`) holds the photo bucket `subby-sync` and the server's photo key; B (`17325497`, "subby-backups") holds `subby-backups-locked` (Object Lock, every backup locked GOVERNANCE 95 days) and the writer key `backup.sh` uses. Bucket policies keep the writer from deleting or changing anything, and the photo key from purging old photo versions, changing the photo bucket, or reaching any backups.
- `buckets.sh` (Mac only) applies all bucket settings (lock, lifecycle, policies) with the admin keys in `~/subby-signing/hetzner-{photo,backup}-admin.env`. Those never go on the server. Hetzner takes up to 15 minutes to apply a change; check with a request that must fail. aws-cli 2.17.0 prints `argument of type 'NoneType' is not iterable` for Hetzner's error replies, so read the status with `--debug`.
- The old bucket `subby-backup` (project A) stays closed to the server until the locked bucket holds a monthly backup (February 2027); then delete it and its old key.
- `ops-setup.sh` (run from the Mac) installs `backup.sh`, `monitor.sh` and their timers.
- `restore-test.sh` restores into a throwaway Postgres on the Mac with `~/subby-backup.key`.
- Backup retention is what the privacy policy promises; change both together.

## Monitoring (LAUNCH.md O3)
- `monitor.sh` (every 5 min) reports `/healthz`, the website, certificates, disk and database to Healthchecks.io (`HC_PING_SERVER`), and `backup.sh` reports each run (`HC_PING_BACKUP`); both timers come from `ops-setup.sh`.
- `monitor.sh` also reads the server's counters (metrics on `127.0.0.1:8788`) and alerts on a 5xx burst or failing pushes, and once a day writes a summary of totals to `stats.log` and `HC_PING_SUMMARY`.
