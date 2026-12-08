# Used by registry build systems (e.g. Glama) to verify the server starts and
# answers MCP introspection. The agy CLI itself is not bundled — the server
# boots without it; tool calls require agy on the host (AGY_PATH).
FROM node:22-alpine AS build
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --ignore-scripts
COPY . .
RUN npm run build

FROM node:22-alpine
WORKDIR /app
ENV NODE_ENV=production
ENV AGY_UPDATE_CHECK=off
COPY package.json package-lock.json ./
RUN npm ci --omit=dev --ignore-scripts
COPY --from=build /app/dist ./dist
USER node
ENTRYPOINT ["node", "dist/index.js"]
