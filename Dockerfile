FROM node:20-alpine
RUN apk add --no-cache openssl

EXPOSE 3000

WORKDIR /app

ENV NODE_ENV=production

COPY package.json package-lock.json* ./

RUN npm ci --omit=dev && npm cache clean --force

COPY . .

RUN npm run build

# exec: сигнал зупинки має дійти до Node, щоб він встиг зберегти буфер подій.
CMD ["sh", "-c", "npm run setup && exec node_modules/.bin/react-router-serve ./build/server/index.js"]
