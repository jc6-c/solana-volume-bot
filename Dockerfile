FROM node:24-slim
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --no-audit --no-fund
COPY tsconfig.json ./
COPY src ./src
COPY data ./data
ENV NODE_ENV=production
CMD ["npx", "tsx", "src/index.ts"]
