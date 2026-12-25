# Build stage: compile the backend with tsup.
FROM node:22-alpine AS build
WORKDIR /app
COPY package.json package-lock.json .npmrc ./
COPY backend/package.json backend/
COPY frontend/package.json frontend/
RUN npm ci --ignore-scripts
COPY tsconfig.base.json ./
COPY backend backend
COPY frontend frontend
RUN npm run build -w @krikbuzz/web && npm run build -w @krikbuzz/api

# Runtime stage: production deps + built output only.
FROM node:22-alpine AS runtime
WORKDIR /app
ENV NODE_ENV=production
COPY package.json package-lock.json .npmrc ./
COPY backend/package.json backend/
COPY frontend/package.json frontend/
RUN npm ci --omit=dev --ignore-scripts && npm cache clean --force
COPY --from=build /app/backend/dist backend/dist
COPY --from=build /app/backend/migrations backend/migrations
COPY --from=build /app/frontend/dist frontend/dist
COPY certs certs
EXPOSE 3000
USER node
# API (also serves the built PWA). Run the worker as a second container with
# `node backend/dist/worker.js` sharing the same env.
CMD ["node", "backend/dist/index.js"]
