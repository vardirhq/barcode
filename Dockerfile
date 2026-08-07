# syntax=docker/dockerfile:1

FROM node:22-alpine AS build
WORKDIR /app

COPY package.json package-lock.json tsconfig.base.json tsconfig.json ./
COPY packages/protocol/package.json packages/protocol/
COPY packages/relay/package.json packages/relay/
COPY packages/receiver/package.json packages/receiver/
COPY packages/scanner-web/package.json packages/scanner-web/
RUN npm ci

COPY packages/ packages/
RUN npm run build


FROM node:22-alpine AS deps
WORKDIR /app
COPY package.json package-lock.json ./
COPY packages/protocol/package.json packages/protocol/
COPY packages/relay/package.json packages/relay/
COPY packages/receiver/package.json packages/receiver/
COPY packages/scanner-web/package.json packages/scanner-web/
# Whole workspace rather than `-w @barcode/relay`: npm may or may not nest a
# workspace's node_modules depending on hoisting, and a COPY of a path that
# turns out not to exist fails the build. The front-end runtime deps this pulls
# in are small, and devDependencies are omitted either way.
RUN npm ci --omit=dev


FROM node:22-alpine AS runtime
WORKDIR /app
ENV NODE_ENV=production

RUN apk add --no-cache tini

# Workspace symlinks inside node_modules point at /app/packages/*, which the
# COPYs below satisfy for the two packages the relay actually loads.
COPY --from=deps /app/node_modules node_modules
COPY package.json ./
COPY packages/relay/package.json packages/relay/
COPY --from=build /app/packages/protocol/dist packages/protocol/dist
COPY --from=build /app/packages/protocol/package.json packages/protocol/
COPY --from=build /app/packages/relay/dist packages/relay/dist
COPY --from=build /app/packages/receiver/dist packages/receiver/dist
COPY --from=build /app/packages/scanner-web/dist packages/scanner-web/dist

USER node
EXPOSE 3000

HEALTHCHECK --interval=30s --timeout=3s --start-period=5s \
  CMD node -e "fetch('http://127.0.0.1:3000/healthz').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"

# tini reaps zombies and forwards SIGTERM, so the relay's graceful shutdown
# actually runs and sessions are closed rather than dropped.
ENTRYPOINT ["/sbin/tini", "--"]
CMD ["node", "packages/relay/dist/main.js"]
