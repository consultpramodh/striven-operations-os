# Operations app. Data lives in mounted volumes, never in the image.
FROM node:22-bookworm-slim
WORKDIR /app
ENV NODE_ENV=production HOST=0.0.0.0 PORT=8787 OPS_DATA_DIR=/data/ops-data RECEIPTS_DATA_DIR=/data/receipts-data \
    OPS_USERS=/data/tenant-manifest/users.json OPS_CONFIG=/data/tenant-manifest/ops.config.json \
    RECEIPTS_CONFIG=/data/tenant-manifest/receipts.config.json
COPY package.json package-lock.json ./
# tsx runs the TypeScript directly, so dev dependencies are needed at run time.
RUN npm ci --ignore-scripts --include=dev && npm cache clean --force
COPY src ./src
COPY web ./web
COPY tsconfig.json ./
COPY deploy/entrypoint.sh /usr/local/bin/entrypoint.sh
RUN mkdir -p /data && chown -R node:node /data
# Starts as root only to prepare /data (a mounted disk is root-owned), then drops to "node".
ENTRYPOINT ["/usr/local/bin/entrypoint.sh"]
EXPOSE 8787
HEALTHCHECK --interval=30s --timeout=5s CMD node -e "fetch('http://127.0.0.1:'+(process.env.PORT||8787)+'/healthz').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"
CMD ["node", "--import", "tsx", "src/server/main.ts"]
