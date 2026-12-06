FROM node:22-alpine AS builder
WORKDIR /app
COPY package.json tsconfig.base.json ./
COPY packages/shared/package.json packages/shared/
COPY services/notification-dept/package.json services/notification-dept/
RUN npm install --workspace=@pariksha/shared --workspace=@pariksha/notification-dept --ignore-scripts
COPY packages/shared packages/shared
COPY services/notification-dept services/notification-dept
RUN npm run build --workspace=@pariksha/shared && npm run build --workspace=@pariksha/notification-dept

FROM node:22-alpine
WORKDIR /app
COPY --from=builder /app/node_modules ./node_modules
COPY --from=builder /app/packages/shared/dist ./packages/shared/dist
COPY --from=builder /app/packages/shared/package.json ./packages/shared/
COPY --from=builder /app/services/notification-dept/dist ./services/notification-dept/dist
COPY --from=builder /app/services/notification-dept/migrations ./services/notification-dept/migrations
COPY --from=builder /app/services/notification-dept/package.json ./services/notification-dept/
CMD ["node", "services/notification-dept/dist/index.js"]
