FROM node:22-alpine AS builder
WORKDIR /app
COPY package.json tsconfig.base.json ./
COPY packages/shared/package.json packages/shared/
COPY services/scoring-result/package.json services/scoring-result/
RUN npm install --workspace=@pariksha/shared --workspace=@pariksha/scoring-result --ignore-scripts
COPY packages/shared packages/shared
COPY services/scoring-result services/scoring-result
RUN npm run build --workspace=@pariksha/shared && npm run build --workspace=@pariksha/scoring-result

FROM node:22-alpine
WORKDIR /app
COPY --from=builder /app/node_modules ./node_modules
COPY --from=builder /app/packages/shared/dist ./packages/shared/dist
COPY --from=builder /app/packages/shared/package.json ./packages/shared/
COPY --from=builder /app/services/scoring-result/dist ./services/scoring-result/dist
COPY --from=builder /app/services/scoring-result/migrations ./services/scoring-result/migrations
COPY --from=builder /app/services/scoring-result/package.json ./services/scoring-result/
CMD ["node", "services/scoring-result/dist/index.js"]
