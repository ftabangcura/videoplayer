FROM node:24-bookworm-slim

# ffmpeg repackages live channels (MPEG-TS) as HLS for the browser.
RUN apt-get update \
 && apt-get install -y --no-install-recommends ffmpeg \
 && rm -rf /var/lib/apt/lists/*

WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev --ignore-scripts && npm cache clean --force

COPY server.js auth.js ./
COPY public ./public
# A new volume mounted here inherits this ownership.
RUN mkdir /data && chown node:node /data

ENV HOST=0.0.0.0 PORT=8080 FFMPEG_PATH=/usr/bin/ffmpeg
EXPOSE 8080
USER node
CMD ["node", "server.js"]
