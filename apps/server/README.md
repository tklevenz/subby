# Subby Sync server

The sync server for Subby, the private baby tracker. It relays end-to-end encrypted data between a family's phones and stores only
what it needs to do that: ids, public keys, signatures, versions, timestamps of writes, sizes, and ciphertext.
It can't read names, entries or photos.

License: AGPL-3.0 (the app and the shared package are MIT).

## Self-hosting with Docker

You need a Linux machine with Docker (Compose v2) and this repository on it.

```sh
git clone https://github.com/tklevenz/subby.git    # or copy it over, e.g. with rsync
cd subby/apps/server
cp docker.env.example .env
# Set POSTGRES_PASSWORD in .env, e.g. to the output of: openssl rand -hex 24
```

### With HTTPS (recommended)

Release builds of the app only talk to `https://` servers. Point a domain (or subdomain) at the machine, open
ports 80 and 443, set `DOMAIN=sync.example.com`, `HTTP_BIND=127.0.0.1` and `TRUST_PROXY=uniquelocal` in `.env` (the second keeps
plain HTTP off the network, so nothing can reach the server around the certificate; the third lets request limits
see each client's IP instead of Caddy's), then:

```sh
docker compose --profile https up -d --build
```

If the domain has an IPv6 address (an `AAAA` record), give the compose network IPv6 too (Docker 27 or newer):
otherwise Docker forwards IPv6 clients from its own gateway address, and the request limits count every IPv6 user
as one. Add this to the end of `docker-compose.yml`:

```yaml
networks:
  default:
    enable_ipv6: true
```

Caddy gets and renews a Let's Encrypt certificate automatically. In the app: Settings → Sync → Sync server
`https://sync.example.com`.

Behind another reverse proxy (nginx, Traefik…): login tokens travel in the `Authorization` header, which proxies
don't log. Older versions of the app send the live socket's token in its URL (`/v1/live?token=…`) instead,
and many proxies log URLs by default, so turn off access logs for `/v1/live`, or update the apps. The shipped Caddy
keeps no access log.

The server's own log names no families, phones, records or IP addresses (errors are logged by class, database
error code and route only). Both compose files keep at most 5 × 10 MB of log per container.

### Plain HTTP (LAN or VPN only)

```sh
docker compose up -d --build
```

The server listens on port 8787 on every interface (`HTTP_PORT` changes the port, `HTTP_BIND` the address). Development builds of the app accept `http://`
addresses; release builds don't. Don't expose plain HTTP to the internet: the data is encrypted, but login
tokens are not.

### Checking it

```sh
docker compose ps                              # both services "healthy"
curl http://localhost:8787/v1/info             # {"service":"subby-sync",...}
docker compose logs -f server
```

Counters since the server started (requests per route and outcome, pushes, purchase checks; Prometheus text, no
ids or IP addresses) are on port 8788 of the container's own loopback, so nothing outside the container reaches
them. `?totals=1` adds totals from the database (families by tier, devices by access, records, photos):

```sh
docker compose exec server node -e "fetch('http://127.0.0.1:8788/metrics?totals=1').then(r => r.text()).then(console.log)"
```

### Updating

```sh
git pull
docker compose --profile https up -d --build   # or without --profile https
```

Database migrations run automatically when the server starts.

### Backups

Everything lives in two Docker volumes: `db` (Postgres) and `blobs` (encrypted photos). Back up both, for
example:

```sh
docker compose exec db pg_dump -U subby subby | gzip > subby-$(date +%F).sql.gz
docker run --rm -v server_blobs:/data -v "$PWD":/backup alpine tar czf /backup/blobs-$(date +%F).tgz -C /data .
```

(The volume name starts with the Compose project name, by default the folder name `server`; see
`docker volume ls`.) Backups contain only encrypted data, but keep them private anyway.

### Restoring a backup

The phones hold all of the family's data, so a restored server gets back from them whatever happened after the
backup. Restore the database (and the photos), then tell the phones:

```sh
docker compose stop server
docker compose exec db dropdb -U subby --force subby
docker compose exec db createdb -U subby subby
gunzip -c subby-2026-11-10.sql.gz | docker compose exec -T db psql -U subby -d subby -v ON_ERROR_STOP=1 -q
docker compose start server
docker compose exec server node dist/admin.js restored
```

On their next sync, the phones give back the newer phone list (paired and removed phones, new keys), photos and
entries, and pull everything again. Don't skip `restored`: until it ran, the server refuses the phone list back and
those phones' syncs fail. Nobody has to do anything, with one exception: a family whose phones all
joined after the backup isn't on the server at all, and its phones say they're no longer in a family, like after
the family was deleted. They set up sync again; their data is still on them.

### Building the image elsewhere

The image builds from the repository root:

```sh
docker build -f apps/server/Dockerfile -t subby-sync .
# For a server with another CPU architecture, e.g. building on an Apple Silicon Mac for an x86 server:
docker buildx build --platform linux/amd64 -f apps/server/Dockerfile -t subby-sync --load .
docker save subby-sync | gzip | ssh my-server 'gunzip | docker load'
```

With a prebuilt image on the server, `docker compose up -d` (without `--build`) uses it.

## Admin (hosted)

Subby Family without a payment (our own family, support, press; `backup`, 1 device, is still accepted though no longer sold) is granted from inside the container, never over HTTP:

```sh
docker compose exec server node dist/admin.js status <family-id>
docker compose exec server node dist/admin.js grant <family-id> family    # or backup
docker compose exec server node dist/admin.js revoke-grants <family-id>
docker compose exec server node dist/admin.js refund GPA.1234-5678-9012-34567    # a Google Play order
docker compose exec server node dist/admin.js restored          # after restoring a backup (see above)
```

A grant belongs to the family, like a purchase, so it covers its devices through reinstalls and re-joins, and goes when the family is deleted. The family id is on the app's Sync screen. Devices see a change on their next sync.

`refund` pays a Google Play order back in full (the buyer's receipt has its number) and ends what it unlocked. Use it instead of a refund in Play Console, which Google may not report to the server; for an order already refunded there, it only takes the purchase back. App Store refunds arrive by themselves.

## Configuration

| Variable | Default | |
|---|---|---|
| `DATABASE_URL` | (set by Compose) | Postgres connection string |
| `PORT` | `8787` | |
| `MODE` | `self` | `self` (no quotas or payment, no push) or `hosted` |
| `BLOB_STORE` | `disk` | `disk` (`BLOB_DIR`, `/data/blobs` in the image) or `s3` |
| `S3_BUCKET`, `S3_REGION`, `S3_ENDPOINT`, `S3_ACCESS_KEY_ID`, `S3_SECRET_ACCESS_KEY` | | for `BLOB_STORE=s3`, any S3-compatible storage. The keys are required (`AWS_ACCESS_KEY_ID`, `AWS_SECRET_ACCESS_KEY`, `AWS_SESSION_TOKEN`, `AWS_REGION` work too); AWS profiles and instance roles aren't supported |
| `PUSH` | `none` (`fcm` when hosted) | background "sync now" pings via Firebase Cloud Messaging |
| `FCM_SERVICE_ACCOUNT` | | for `PUSH=fcm`: path to the Firebase service-account key (`/secrets/firebase.json`, from `./secrets`) |
| `APNS_KEY`, `APNS_KEY_ID`, `APNS_TEAM_ID` | | iOS push: path to an APNs auth key (`/secrets/apns.p8`), its key id and the team id. `APNS_TOPIC` (`baby.subby.app`) is the app's bundle id |
| `RATE_LIMIT` | `on` | per-client request limits (429 past them; generous, to stop scripts) or `off` |
| `GOOGLE_PLAY_SERVICE_ACCOUNT` | | hosted only: a Google service account with access to the app in the Play Console, for checking purchases and refunds (`/secrets/play.json`) |
| `GOOGLE_PLAY_PACKAGE`, `APPLE_BUNDLE_ID` | `baby.subby.app` | hosted only: the app whose purchases count |
| `APPLE_ALLOW_SANDBOX` | | hosted only: `1` accepts TestFlight/sandbox purchases (dogfooding); `APPLE_IAP=off` turns App Store purchases off |
| `TEST_PURCHASES` | | `1` adds a pretend store, so the app's unlock screens can be tried end to end without paying (with `MODE=hosted`). **Never on a public server:** anyone could unlock |
| `METRICS_PORT` | `8788` | the counters above, on the container's 127.0.0.1 only; `off` for none |
| `TRUST_PROXY` | (none) | reverse proxies whose `X-Forwarded-For` to believe: `uniquelocal` for Caddy in this compose, or addresses/ranges |

Without push, phones sync while the app is open, and in the background as often as the phone allows (roughly
every 15 minutes or more). Push only reaches app builds made with the same Firebase project as the key, so the
store app can't be pushed to from a self-hosted server; if you build the app yourself with your own
`google-services.json`, `PUSH=fcm` with your project's key works. iPhones are reached the same way with an APNs key
from the team that signs the app (a background push, which iOS may delay or skip when the phone is saving power);
development builds get sandbox tokens, which the server tries when production doesn't know a token. A push key that
doesn't load is reported in the log (`iOS push (APNS_KEY) is off: …`), and the server starts without that push.

## Development

See the repository's `AGENTS.md`: `pnpm db:up` (Postgres on port 54329), `pnpm serve:dev`, `pnpm test`.
