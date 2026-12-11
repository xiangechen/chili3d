# Pinned by tag and digest: a rebuild uses the same images. Update both together.
FROM node:24.24.0-alpine3.24@sha256:0a86784c21bbebb1d901d01fcfb06659da580c0d7e81a712d93e4fa2fb3a89f0 AS builder
WORKDIR '/app'
COPY . .
RUN npm ci && npm run build

FROM nginx:1.30.9-alpine3.24@sha256:f4d899d80aace5e118306956588eb256be0a1bcac97058d98e4788cd1c9082d5
COPY --from=builder /app/dist /usr/share/nginx/html
