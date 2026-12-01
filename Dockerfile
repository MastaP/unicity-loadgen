# Unattended load generator (service/), one network per container; see compose.yaml.
FROM node:22-alpine

WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev --ignore-scripts && npm cache clean --force
COPY src/ src/
COPY service/ service/

ENV NODE_ENV=production LOG_DIR=/logs
# compose overrides the user so files in ./logs belong to the host user.
USER node
CMD ["node", "service/main.js"]
