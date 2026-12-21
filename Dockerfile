# Multi-arch base pinned by digest (index digest covers linux/amd64 and linux/arm64).
FROM docker.io/library/node:22-alpine@sha256:83d923b3c7447fd998cbada9d918d67f64efc7375a104f4ce681f0e8cd496400
WORKDIR /app
ENV NODE_ENV=production PORT=8080
COPY package.json package-lock.json ./
RUN npm ci --omit=dev --ignore-scripts --no-audit --no-fund
COPY src ./src
COPY config ./config
USER node
EXPOSE 8080
CMD ["node", "src/server.mjs"]
