# Temby

A personal movie & TV watch archive built with **Next.js 15**, **Prisma**, **SQLite**, **Trakt** (OAuth + PKCE), and **TMDB**.

## Features

- Sync and browse watched movies, TV shows, and episode history via Trakt OAuth (PKCE, no client secret required)
- Fetch metadata and cached posters from TMDB
- Add manual watch history, edit history dates, upload custom avatars, and attach ticket stubs
- Hardened Docker deployment (`read_only: true`, non-root `1001:1001`, dropped Linux capabilities, SQLite WAL backups)

## Quick Start (Docker Compose)

1. Copy the example environment file and fill in your own values:

   ```bash
   cp .env.example .env
   ```

   Required variables:
   - `APP_URL`: Your public HTTPS origin (e.g. `https://temby.example.com`)
   - `TRAKT_ALLOWED_USERNAME`: Your Trakt username (and/or `TRAKT_ALLOWED_USER_ID`)
   - `TRAKT_CLIENT_ID`: Your Trakt OAuth application Client ID
   - `TOKEN_ENCRYPTION_KEY`: 64-character hex string (32 random bytes, e.g. `openssl rand -hex 32`)
   - `TMDB_READ_ACCESS_TOKEN`: Optional TMDB API Read Access Token

2. Prepare the data directory with UID/GID `1001:1001` and create the Docker proxy network (or adjust `compose.yaml`):

   ```bash
   mkdir -p data && chown 1001:1001 data
   docker network create proxy
   ```

3. Build and start:

   ```bash
   docker compose up -d --build
   ```

## Local Development

```bash
npm ci
npm run db:generate
npm run db:deploy
npm test
npm run typecheck
npm run dev
```

## Notes

- Never commit `.env`, `data/`, `backups/`, or SQLite database files.
- The container listens on port `3000` internally (mapped to `127.0.0.1:4317:3000` in `compose.yaml`).
