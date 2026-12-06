FROM node:22-alpine AS builder
WORKDIR /app
ARG VITE_IDENTITY_URL
ARG VITE_ALLOCATION_URL
ARG VITE_SCORING_URL
ARG VITE_NOTIFICATION_URL
ARG VITE_SIMULATORS_URL
COPY frontend/package.json frontend/
RUN npm install --prefix frontend --ignore-scripts
COPY frontend frontend
RUN npm run build --prefix frontend

FROM nginx:alpine
COPY frontend/nginx.conf /etc/nginx/conf.d/default.conf
COPY --from=builder /app/frontend/dist /usr/share/nginx/html
EXPOSE 80
CMD ["nginx", "-g", "daemon off;"]
