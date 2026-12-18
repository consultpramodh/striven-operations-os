#!/usr/bin/env bash
# Encrypted backup of the app's own data: leads, price runs, field and audit records,
# receipt photos, users and config. Striven itself is the system of record and is not copied.
#
#   BACKUP_PUBLIC_KEY=/path/backup-key.pub.pem DATA_DIR=deploy/data BACKUP_DIR=/var/backups/cf-ops scripts/backup.sh
#
# Only the matching private key, kept off the server, can open a backup. Run daily from cron;
# backups older than KEEP_DAYS (default 30) are removed. Copy BACKUP_DIR off the server too.
set -euo pipefail
: "${BACKUP_PUBLIC_KEY:?set BACKUP_PUBLIC_KEY to the backup public key (PEM)}"
DATA_DIR="${DATA_DIR:-deploy/data}"
BACKUP_DIR="${BACKUP_DIR:-backups}"
KEEP_DAYS="${KEEP_DAYS:-30}"
[ -d "$DATA_DIR" ] || { echo "No data folder at $DATA_DIR" >&2; exit 1; }

umask 077
mkdir -p "$BACKUP_DIR"
stamp="$(date +%Y%m%d-%H%M%S)"
work="$(mktemp -d)"
trap 'rm -rf "$work"' EXIT

tar -C "$DATA_DIR" -czf "$work/data.tgz" .
openssl rand -hex 32 | tr -d "\n" > "$work/k"
openssl enc -aes-256-cbc -pbkdf2 -salt -in "$work/data.tgz" -out "$work/data.tgz.enc" -pass file:"$work/k"
openssl pkeyutl -encrypt -pubin -inkey "$BACKUP_PUBLIC_KEY" -pkeyopt rsa_padding_mode:oaep -in "$work/k" -out "$work/key.enc"
tar -C "$work" -cf "$BACKUP_DIR/cf-ops-$stamp.tar" data.tgz.enc key.enc
find "$BACKUP_DIR" -name 'cf-ops-*.tar' -mtime +"$KEEP_DAYS" -delete
echo "Backup written: $BACKUP_DIR/cf-ops-$stamp.tar"
