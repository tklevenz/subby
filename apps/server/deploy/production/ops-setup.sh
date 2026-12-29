#!/usr/bin/env bash
# Sets up backups (LAUNCH.md O2) and monitoring (O3) on the official server. Run from the Mac, once and after
# changing one of these files (safe to re-run; deploy.sh also copies the scripts, but not the timers):
#   apps/server/deploy/production/ops-setup.sh
#
# - Installs age and rclone, backup.sh and a systemd timer (03:30 UTC nightly) in /opt/subby.
# - Installs monitor.sh and a timer (every 5 minutes) reporting to Healthchecks.io (HC_PING_SERVER; backup.sh
#   reports to HC_PING_BACKUP).
# - Runs a first backup and lists the bucket.
# The buckets' settings (retention, lock, lifecycle, who may do what) are buckets.sh's: it runs with admin keys that
# stay on the Mac, since the keys on the server mustn't be able to change them.
set -euo pipefail

HOST=${SUBBY_HOST:-subby}
DIR=/opt/subby
HERE=$(cd "$(dirname "$0")" && pwd)

echo "→ Installing backup.sh, monitor.sh and their timers on $HOST"
scp -q "$HERE/backup.sh" "$HERE/monitor.sh" "$HOST:$DIR/"
ssh "$HOST" "set -e
  chmod 0700 $DIR/backup.sh $DIR/monitor.sh
  # The settings and keys: root only, the push and Play keys also readable by the server (uid 1000 in its image).
  chmod 0600 $DIR/.env
  chown -R root:1000 $DIR/secrets && chmod 0750 $DIR/secrets && find $DIR/secrets -type f -exec chmod 0640 {} +
  command -v age >/dev/null && command -v rclone >/dev/null || (apt-get update -qq && DEBIAN_FRONTEND=noninteractive apt-get install -y -qq age rclone >/dev/null)
  cat > /etc/systemd/system/subby-backup.service <<'EOF'
[Unit]
Description=Subby Sync database backup
After=docker.service
Requires=docker.service

[Service]
Type=oneshot
WorkingDirectory=$DIR
ExecStart=$DIR/backup.sh
Nice=10
# A hung dump or upload mustn't block the next nights' runs (a run takes about a minute).
TimeoutStartSec=30min
EOF
  cat > /etc/systemd/system/subby-backup.timer <<'EOF'
[Unit]
Description=Nightly Subby Sync database backup

[Timer]
OnCalendar=*-*-* 03:30:00 UTC
RandomizedDelaySec=10min
Persistent=true

[Install]
WantedBy=timers.target
EOF
  cat > /etc/systemd/system/subby-monitor.service <<'EOF'
[Unit]
Description=Subby Sync health report to Healthchecks.io
After=docker.service

[Service]
Type=oneshot
WorkingDirectory=$DIR
ExecStart=$DIR/monitor.sh
# Each check has its own timeout; this stops a run that still hangs before the next one is due.
TimeoutStartSec=4min
EOF
  cat > /etc/systemd/system/subby-monitor.timer <<'EOF'
[Unit]
Description=Subby Sync health report every 5 minutes

[Timer]
OnBootSec=2min
OnUnitActiveSec=5min

[Install]
WantedBy=timers.target
EOF
  systemctl daemon-reload
  systemctl enable --now subby-backup.timer subby-monitor.timer >/dev/null"

echo "→ Health check"
ssh "$HOST" "$DIR/monitor.sh --dry && systemctl start subby-monitor.service"

echo "→ First backup"
ssh "$HOST" "systemctl start subby-backup.service && journalctl -u subby-backup.service -n 3 --no-pager -o cat && $DIR/backup.sh --list"
