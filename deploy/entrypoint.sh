#!/bin/sh
# Container start: prepares /data, then runs the app as the unprivileged "node" user.
#
# Private files come from /etc/secrets (Render "Secret Files", or any read-only mount):
#   ops.config.json, receipts.config.json  copied on every start (the secret is the source)
#   users.json                             copied only if /data has none yet; after that the
#                                          People screen owns it
set -eu
mkdir -p /data/tenant-manifest /data/ops-data /data/receipts-data
for f in ops.config.json receipts.config.json; do
  if [ -f "/etc/secrets/$f" ]; then cp "/etc/secrets/$f" "/data/tenant-manifest/$f"; fi
done
if [ ! -f /data/tenant-manifest/users.json ] && [ -f /etc/secrets/users.json ]; then
  cp /etc/secrets/users.json /data/tenant-manifest/users.json
fi
if [ "$(id -u)" = "0" ]; then
  chown -R node:node /data
  chmod 600 /data/tenant-manifest/*.json 2>/dev/null || true
  exec setpriv --reuid=node --regid=node --init-groups "$@"
fi
exec "$@"
