# Operations Runbook

For whoever is looking after the server — a person, or a Claude Code session
running on the box. Read [security.md](security.md) before changing anything that
touches logging.

## Shape of the deployment

One host runs two containers:

- **caddy** — TLS termination and reverse proxy, ports 80/443.
- **relay** — the Node process, listening on 3000, not exposed publicly.

The relay serves the receiver at `/` and the phone scanner at `/p/` from static
files baked into the image. There is no database, no cache, and no volume holding
application data — session state is in the relay's memory and dies with it.

That last point drives everything below: **restarting the relay ends every live
session.** Nothing is corrupted and nothing is lost permanently, but any
technician mid-setup has to re-pair. Deploy accordingly.

## First-time setup

```bash
sudo adduser --system --group --home /srv/barcode deploy
sudo usermod -aG docker deploy          # docker group == root; see the note below
sudo -u deploy git clone <repo-url> /srv/barcode
cd /srv/barcode
sudo -u deploy cp .env.example .env
sudo -u deploy $EDITOR .env             # set PUBLIC_ORIGIN and SITE_ADDRESS
sudo -u deploy ./deploy.sh
```

Point DNS at the host first — Caddy provisions its certificate on first start and
will retry noisily until the name resolves.

> Membership of the `docker` group is equivalent to root on the host. If that is
> too much for this box, run the containers rootless or give `deploy` a scoped
> sudoers entry for `docker compose` only, and drop the group.

## Deploying

Normally: push to `main`, and the Deploy workflow runs tests, then runs
`deploy.sh` over SSH.

By hand, on the server:

```bash
cd /srv/barcode
./deploy.sh              # tip of main
./deploy.sh <git-sha>    # a specific commit
```

`deploy.sh` fetches, checks out, rebuilds, waits for health, and **rolls back to
the previous commit automatically if the new one does not come up healthy**. A
failed deploy should cost a technician nothing.

Always deploy through git. Editing files directly on the server puts it in a
state no one can reproduce, and the next `deploy.sh` silently discards the edit.

## Rolling back

```bash
cd /srv/barcode
git log --oneline -10
./deploy.sh <previous-sha>
```

## Checking it is alive

```bash
curl -fsS https://scanner.example/healthz     # {"ok":true,"sessions":N}
docker compose ps
docker compose logs -f relay --tail=100
```

`sessions` is a live count. Zero at 3am is normal; zero at midday when someone is
reporting a problem is a signal.

## Reading the logs

Logs are one JSON object per line, and by design contain **no scan values and no
tokens**. Useful events:

| Event | Means |
| --- | --- |
| `session_created` | Someone opened the receiver page |
| `receiver_connected` | The browser's WebSocket attached |
| `scanner_paired` | A phone scanned the QR successfully |
| `scanner_reconnected` | A phone recovered from a network blip |
| `scan_received` | A scan was relayed — with format and length, never the value |
| `scan_buffered` | Receiver was away; the scan is held briefly |
| `scan_refused` | Buffer full — the phone was told the scan did not land |
| `auth_failed` | Bad token. Occasional is noise; a burst is worth a look |
| `session_ended` | With a reason: `ended_by_receiver`, `idle`, `expired`, `replaced` |

Follow one session:

```bash
docker compose logs relay | grep '"session":"pZ8GDFzut6Iz_iADipv0lw"'
```

If you ever find a scan value in a log line, that is a security bug, not an
operational curiosity. There is a test guarding this
(`packages/relay/test/logging.test.ts`) — work out how it was bypassed.

## Troubleshooting

**Phones pair, then drop after ~30 seconds.**
Almost always a proxy idle timeout below the relay's 25s heartbeat. Check
`read_timeout` in the `Caddyfile`; anything under 60s is asking for it. If you
put another proxy or a CDN in front, check its WebSocket timeout too.

**The QR scans but lands on a page that says the session is unavailable.**
`PUBLIC_ORIGIN` in `.env` does not match the URL people actually reach. The
pairing URL is built from it, so a stale value produces QRs pointing somewhere
that no longer serves the app. Fix `.env` and redeploy.

**Certificate errors.**
`docker compose logs caddy`. Usually DNS not pointing here yet, or port 80
blocked — Caddy needs it for the ACME challenge even though traffic is HTTPS.

**Everyone was disconnected at once.**
The relay restarted. Confirm with `docker compose logs relay | grep relay_started`.
Sessions are in memory, so this is expected on every deploy; if it was not a
deploy, look for an OOM kill (`docker inspect` → `OOMKilled`).

**Camera does not open on the phone.**
Browsers require a secure context for `getUserMedia`. Reaching the scanner over
plain HTTP or by raw IP will not work. It must be the HTTPS name.

**`scan_refused` in the logs.**
The receiver was disconnected long enough to fill the 10-scan buffer. The
technician's browser lost its connection; the phone correctly showed a failure
rather than a false success. Usually a network problem on the PC side.

## Changing limits

Session lifetimes, buffer sizes and rate limits all live in
`packages/protocol/src/limits.ts`, deliberately in one file. Change them there
and deploy; do not add environment overrides for security-relevant values, since
a self-hosted deployment should not be able to weaken them by accident.

## Backups

None. There is no persistent application state. The server holds `.env` and a
git checkout; Caddy holds its certificates in a volume, which it can re-obtain
from scratch. Rebuilding this host from the repo takes about five minutes.

## For a Claude Code session running here

`.claude/settings.json` in this repo allowlists the read-only commands above, so
routine checks run without prompting. The rules:

1. **Deploy through `./deploy.sh`.** Never hand-edit files under `/srv/barcode`,
   and never `docker compose up` a locally modified tree.
2. **Never print `.env`, tokens, or scan values** into the session. Not into a
   commit message, not into a PR, not into a comment.
3. **A restart disconnects every live technician.** Outside an incident, say so
   before restarting rather than after.
4. **If a deploy rolls back, stop and report.** Do not retry the same commit
   hoping for a different result — the rollback already told you the answer.
