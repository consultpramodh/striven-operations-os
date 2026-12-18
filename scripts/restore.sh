#!/usr/bin/env bash
# Opens a backup made by backup.sh into a new folder. Never restores over live data.
#   scripts/restore.sh cf-ops-20261218-020000.tar /path/backup-key.pem restored-data
set -euo pipefail
archive="${1:?backup .tar}"; key="${2:?private key PEM}"; out="${3:?new, empty output folder}"
[ ! -e "$out" ] || { echo "$out already exists; choose a new folder" >&2; exit 1; }
work="$(mktemp -d)"; trap 'rm -rf "$work"' EXIT
tar -C "$work" -xf "$archive"
openssl pkeyutl -decrypt -inkey "$key" -pkeyopt rsa_padding_mode:oaep -in "$work/key.enc" -out "$work/k"
openssl enc -d -aes-256-cbc -pbkdf2 -in "$work/data.tgz.enc" -out "$work/data.tgz" -pass file:"$work/k"
mkdir -p "$out" && tar -C "$out" -xzf "$work/data.tgz"
echo "Restored into $out"
