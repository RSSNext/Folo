# The service on Node, for a server of one's own. README.md has its settings. Build the file it runs first:
#   pnpm --filter @follow/ota build:node && docker build apps/ota
FROM node:24-alpine
ENV NODE_ENV=production TZ=UTC PORT=3000 DATA_DIR=/data
# The server that knows the version in the Microsoft Store has a certificate from this root, which Node does not know.
ENV NODE_EXTRA_CA_CERTS=/app/microsoft-root-ca-2011.pem
RUN mkdir /data && chown 65532:65532 /data
COPY src/node/microsoft-root-ca-2011.pem dist/node/server.mjs /app/
USER 65532:65532
EXPOSE 3000
CMD ["node", "/app/server.mjs"]
