FROM node:22-alpine
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev
COPY index.js ./
ENV WA_GATEWAY_HOST=0.0.0.0 WA_AUTH_DIR=/data/auth NODE_ENV=production
VOLUME ["/data"]
EXPOSE 3000
CMD ["node", "index.js"]
