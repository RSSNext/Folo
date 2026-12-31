# The server for the pages of app.folo.is that need one: sign-in, shared feeds, lists and profiles, and
# their preview pictures (server/main.ts). `pnpm run build:server` leaves all of it in dist/node, so
# there is nothing to install here.
FROM node:24-alpine@sha256:deb5d6677935319519001805859a80efb24b45a7e9e291f574809f3b938eba6f

LABEL org.opencontainers.image.source=https://github.com/RSSNext/Folo

ENV NODE_ENV=production PORT=3000
WORKDIR /app
COPY dist/node ./

USER node
EXPOSE 3000
HEALTHCHECK --interval=10s --timeout=3s --start-period=10s \
  CMD wget -q -O /dev/null "http://127.0.0.1:$PORT/health"
CMD ["node", "index.mjs"]
