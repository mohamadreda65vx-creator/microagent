# MicroAgent — one image for any host (Hostinger VPS, Railway, Fly, ...). Build: docker build -t microagent .
FROM node:22-bookworm-slim AS build
WORKDIR /app
COPY package.json package-lock.json ./
COPY apps/api/package.json apps/api/
COPY apps/web/package.json apps/web/
RUN npm ci --include=dev --no-audit --no-fund
COPY . .
RUN npm run build

FROM node:22-bookworm-slim
WORKDIR /app
ENV NODE_ENV=production
COPY --from=build /app /app
EXPOSE 4000
CMD ["sh", "-c", "node infra/db/bootstrap.mjs && npm run db:migrate:prod && ( [ -z \"$ADMIN_PASSWORD\" ] || npm run admin:create -- \"$ADMIN_EMAIL\" 'Platform Admin' ) && npm start"]
