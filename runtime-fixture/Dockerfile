FROM node:24-bookworm-slim@sha256:115c0283a4266dd3efe6c0cd3841738842d8fd66fb8b4fd2eebbaee2ff7d27b8 AS build
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --no-audit --no-fund
COPY tsconfig.json ./
COPY src ./src
COPY test ./test
COPY operator ./operator
RUN npm run build && npm prune --omit=dev --no-audit --no-fund

FROM node:24-bookworm-slim@sha256:115c0283a4266dd3efe6c0cd3841738842d8fd66fb8b4fd2eebbaee2ff7d27b8
WORKDIR /app
COPY --from=build /app/node_modules ./node_modules
COPY --from=build /app/dist ./dist
COPY --from=build /app/operator-dist ./operator-dist
COPY operator/index.html ./operator/index.html
COPY src/workflows-v1.ts ./src/workflows-v1.ts
COPY src/workflows.ts ./src/workflows.ts
COPY histories ./histories
COPY observability/hook.mjs observability/projection.mjs ./observability/
COPY package.json LICENSE ./
RUN mkdir /data && chown node:node /data
USER node
ENV NODE_ENV=production
CMD ["node", "dist/src/api.js"]
