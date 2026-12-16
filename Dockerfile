FROM node:24-alpine
WORKDIR /app
COPY package.json package-lock.json* ./
RUN npm install --omit=dev
COPY . .
# sessions.json / .auth are runtime data, not baked in
RUN rm -f sessions.json && rm -rf .auth
EXPOSE 3000
ENV PORT=3000 SESSION_TTL_HOURS=24
CMD ["node", "server.js"]
