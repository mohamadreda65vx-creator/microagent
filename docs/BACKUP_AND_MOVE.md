# Backup, and moving to another host (Railway ↔ Hostinger ↔ anywhere)

You keep **two private files**. Together they restore everything.

| File | What it holds | How to get it |
|---|---|---|
| `microagent-data-….mabak` | All data: companies, users, conversations, employees, knowledge, settings (encrypted channel credentials stay encrypted) | Admin → Dashboard → **Full backup → Download data** (asks your password) |
| `microagent-env-….env` | Every key and variable of the running app (OpenRouter, Evolution, Meta, `CHANNEL_SECRET_KEY`, SMTP, DB passwords …) | Same card → **Download settings & keys** |

Do this regularly (e.g. weekly) and before any move. Keep the files off the server (your computer + a private cloud folder). **Never commit them to GitHub.** The `.env` file contains secrets.

Command-line alternative (needs the owner URL): `npm run backup:export -- file.mabak`.

## Move to a Hostinger VPS (Docker, one command)
1. VPS with Ubuntu + Docker (`curl -fsSL https://get.docker.com | sh`). Point your domain's A record to the VPS.
2. `git clone <repo> /opt/microagent && cd /opt/microagent`
3. Copy the downloaded env file to `/opt/microagent/.env`, then **delete** the lines `DATABASE_URL_OWNER`, `DATABASE_URL_APP`, `DATABASE_URL_PLATFORM`, `ADMIN_DATABASE_URL` (compose builds them), and add:
   ```
   DOMAIN=app.your-domain.com
   POSTGRES_ADMIN_PASSWORD=<new long random>
   APP_URL=https://app.your-domain.com
   ```
   Keep `OWNER_PW`, `APP_PW`, `PLATFORM_PW` (or set new 16+ letter/digit values) and **keep `CHANNEL_SECRET_KEY` exactly as it was**.
4. `docker compose up -d --build` — creates the database, roles and tables.
5. Load the data: `docker compose cp file.mabak app:/tmp/d.mabak && docker compose exec app npm run backup:restore -- /tmp/d.mabak`
6. Open the site. Update webhooks that point at the old URL (Evolution API, Meta, Telegram re-registers itself from `APP_URL`).

## Move to a new Railway project
1. New project → add **Postgres** + a service from the GitHub repo.
2. Service Variables → **Raw Editor** → paste the env file. Replace the three `DATABASE_URL_*` and `ADMIN_DATABASE_URL` with the new Postgres values (admin = the Postgres `DATABASE_URL`; owner/app/platform URLs use the same host and database with the users `microagent_owner|app|platform` and their `*_PW`).
3. Deploy once (it creates roles and tables). Then restore from your computer with the new public DB URL:
   `DATABASE_URL_OWNER=<owner url> ADMIN_DATABASE_URL=<admin url> npm run backup:restore -- file.mabak`

## Rules
- Restore only into an **empty** database (it refuses otherwise).
- The backup must come from the same or an older version of the code (newer migrations → deploy the newer code first).
- Test a restore on a spare database before you need it.
