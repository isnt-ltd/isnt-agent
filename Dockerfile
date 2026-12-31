FROM node:24-bookworm-slim@sha256:115c0283a4266dd3efe6c0cd3841738842d8fd66fb8b4fd2eebbaee2ff7d27b8 AS source
WORKDIR /app
COPY package.json package-lock.json ./
COPY apps/server/package.json apps/server/package.json
COPY apps/web/package.json apps/web/package.json
COPY packages/contracts/package.json packages/contracts/package.json
COPY packages/cli/package.json packages/cli/package.json
COPY packages/evals/package.json packages/evals/package.json
COPY packages/routing/package.json packages/routing/package.json
COPY packages/telemetry/package.json packages/telemetry/package.json
COPY packages/tools/package.json packages/tools/package.json
RUN npm ci --no-audit --no-fund
COPY . .

FROM source AS server
# OCR is an explicit local tool. No language model calls or secrets are needed.
RUN apt-get update && apt-get install -y --no-install-recommends tesseract-ocr && rm -rf /var/lib/apt/lists/*
# An opt-in named volume inherits this private directory's ownership on first use.
RUN install -d -o node -g node -m 0700 /var/lib/isnt-agent/telemetry
ENV NODE_ENV=production PORT=3001 HOST=0.0.0.0
USER node
EXPOSE 3001
CMD ["npm", "start", "--workspace", "@isnt/server"]

FROM source AS web-build
ARG VITE_CHAT_ENABLED=true
ARG VITE_TOOLS_ENABLED=true
ENV VITE_CHAT_ENABLED=$VITE_CHAT_ENABLED VITE_TOOLS_ENABLED=$VITE_TOOLS_ENABLED
RUN npm run build --workspace @isnt/web

# Shared API and worker use the same immutable package. The scoped profile still
# requires a separately provisioned, authorized scheduler/database/destination.
FROM node:24-bookworm-slim@sha256:115c0283a4266dd3efe6c0cd3841738842d8fd66fb8b4fd2eebbaee2ff7d27b8 AS shared-runtime-build
WORKDIR /build/runtime-fixture
COPY runtime-fixture/package.json runtime-fixture/package-lock.json ./
RUN npm ci --no-audit --no-fund
COPY runtime-fixture/tsconfig.json runtime-fixture/tsconfig.release.json ./
COPY runtime-fixture/src ./src
COPY runtime-fixture/run-service/src ./run-service/src
COPY runtime-fixture/run-service/client.d.mts runtime-fixture/run-service/client.mjs ./run-service/
COPY packages/contracts/src/shared-run.d.mts packages/contracts/src/shared-run.mjs ../packages/contracts/src/
RUN npm run build:release && npm prune --omit=dev --no-audit --no-fund

FROM node:24-bookworm-slim@sha256:115c0283a4266dd3efe6c0cd3841738842d8fd66fb8b4fd2eebbaee2ff7d27b8 AS shared-runtime
WORKDIR /app
# The build context may come from a checkout with a private umask. Preserve
# non-root runtime readability regardless of the source file's permission bits.
COPY --chmod=0644 LICENSE ./LICENSE
COPY --from=shared-runtime-build --chmod=0644 /build/runtime-fixture/package.json ./package.json
COPY --from=shared-runtime-build /build/runtime-fixture/node_modules ./node_modules
COPY --from=shared-runtime-build /build/runtime-fixture/shared-dist ./shared-dist
COPY --from=web-build /app/apps/web/dist ./web
# COPY --chmod can also affect newly created destination directories. Give
# those directories explicit traversal modes before copying individual files.
RUN install -d -m 0755 /app/observability /app/scripts
COPY --chmod=0644 runtime-fixture/observability/hook.mjs runtime-fixture/observability/projection.mjs ./observability/
COPY --chmod=0644 runtime-fixture/scripts/verify-shared-release.mjs ./scripts/verify-shared-release.mjs
# The installed application is root-owned and read-only to the runtime user.
RUN chmod 0755 /app /app/scripts /app/observability \
    && chmod -R a+rX,go-w /app/shared-dist /app/web /app/node_modules
ENV NODE_ENV=production RUN_SERVICE_MODE=scoped RUN_SERVICE_WEB_DIST=/app/web
USER node
# Check the actual runtime UID's access before loading the verifier itself.
RUN node -e '\
    const fs = require("node:fs"); \
    const dir = fs.constants.R_OK | fs.constants.X_OK; \
    const file = fs.constants.R_OK; \
    for (const [label, path, mode] of [ \
      ["app", "/app", dir], ["scripts", "scripts", dir], \
      ["observability", "observability", dir], ["shared-dist", "shared-dist", dir], \
      ["web", "web", dir], ["node_modules", "node_modules", dir], \
      ["manifest", "package.json", file], ["verifier", "scripts/verify-shared-release.mjs", file], \
      ["telemetry-hook", "observability/hook.mjs", file], ["telemetry-projection", "observability/projection.mjs", file] \
    ]) { \
      try { fs.accessSync(path, mode); } catch (e) { \
        const cause = ["ENOENT", "EACCES", "EPERM"].includes(e.code) ? e.code : "UNKNOWN"; \
        console.error("ERROR: shared release access " + label + " " + cause); \
        process.exit(1); \
      } \
    }'
# Test the installed package layout and workflow bundle without connecting to a service.
RUN node scripts/verify-shared-release.mjs
CMD ["npm", "run", "start:shared"]

FROM nginx:stable-alpine@sha256:83cc137be6094da4a311e2882a048eb15d463ff06250f4c05dd611d27468bdce AS web
COPY nginx.conf /etc/nginx/conf.d/default.conf
COPY --from=web-build /app/apps/web/dist /usr/share/nginx/html
EXPOSE 80
