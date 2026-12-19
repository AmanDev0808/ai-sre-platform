FROM node:24-alpine

WORKDIR /app

# Install production dependencies first to leverage Docker layer caching
COPY package*.json ./
RUN npm ci --omit=dev

# Copy application source
COPY src ./src

# Default runtime configuration (override MONGODB_URI, PRODUCT_SERVICE_URL, PORT, LOG_LEVEL at runtime)
ENV NODE_ENV=production \
    PORT=5003

# Run as non-root user for container security
USER node

EXPOSE 5003

HEALTHCHECK --interval=30s --timeout=5s --start-period=15s --retries=3 \
  CMD node -e "const port = process.env.PORT || 5003; fetch('http://127.0.0.1:' + port + '/health').then((res) => process.exit(res.ok ? 0 : 1)).catch(() => process.exit(1));"

CMD ["node", "src/server.js"]
