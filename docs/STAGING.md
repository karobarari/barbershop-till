# Staging

## What staging is

Staging is a second copy of the till, on its own web address and with its own database. The booking system is built and tried there, so the live till in the shops and its data are never touched until go-live.

| | Live till | Staging |
|---|---|---|
| Code | `main` branch | `bookings` branch |
| Render web service | `barbershop-till` | `barbershop-staging` |
| Database | `barbershop-db` | `barbershop-db-staging` (a copy of live) |
| `APP_ENV` | `production` (or not set) | `staging` |
| Looks like | the normal till | an orange "STAGING" bar across the top of every page |

Rules for staging:

- **Never put the staging address on a shop tablet.** Cuts logged there don't count.
- **Staging holds real client details**, because it's a copy of live. Keep its passwords different from live and don't share its address.
- **Staging never texts or emails clients.** Messages are only written to the log, except to the numbers and emails listed in `STAGING_ALLOWED_RECIPIENTS` (use your own, for testing).

## How work moves

1. Each step is built on its own branch, started from `bookings`:
   `git checkout bookings && git pull`, then `git checkout -b step-NN-short-name`.
2. Its pull request goes **into `bookings`**. GitHub runs `npm test` on it automatically. Claude Code reviews it, fixes what the review finds and merges it once the tests pass; you don't need to review it.
3. Once merged, Render deploys `bookings` to staging. Check the change there.
4. Nothing reaches the shops until the go-live merge (below).

## Bringing a till fix into the booking work

If the live till needs a fix before go-live, fix it on `main` as normal (branch from `main`, pull request into `main`). Then copy the fix across so the booking work has it too:

```
git checkout bookings
git pull
git merge main
git push
```

If git reports a conflict, stop and ask for help rather than guessing.

## Refreshing staging's data from live

Do this before any step that changes the database, and before the go-live rehearsal, so staging is tested against today's real data.

1. In Render, open `barbershop-db` → **Recovery** → **Point-in-Time Recovery**. Restore to now, as a **new** database (for example `barbershop-db-staging-2`), region Frankfurt. This leaves live as it is. (Point-in-time recovery needs the live database on a paid plan.)
2. Copy the new database's **internal** connection string.
3. Open the `barbershop-staging` web service → **Environment**, and replace `DATABASE_URL` with the new string. Save; Render restarts staging.
4. Do the same for any staging cron jobs (notifications, backups) so they use the new database.
5. Check staging shows the orange bar and yesterday's real till entries.
6. Delete the old staging database in Render, **after** double-checking its name ends in `-staging`. Never delete `barbershop-db`.

## Go-live merge

Rehearse first (29–30 Dec): refresh staging from live as above, let `bookings` deploy to it, and check the database changes run cleanly and the till's history and End of day totals are unchanged.

Then on 31 Dec, **after both shops have closed**:

1. In Render, make a manual backup of `barbershop-db` and write down the time.
2. On GitHub, open a pull request from `bookings` into `main`. Check it's exactly the version tested on staging, then merge it. Render deploys it to the live till and adds the new tables.
3. Check `/api/health` on the live address, log a test cut in the live till and void it, and check End of day still matches.
4. If anything is wrong: in Render, redeploy the previous version of `barbershop-till`. Only if data was damaged, restore `barbershop-db` to the time you wrote down.
5. Carry on with the go-live checklist in `docs/build-steps.md`.

Two quiet weeks after go-live, delete the staging service and database, and from then on work on `main` with feature branches.

## Settings

| Variable | Live | Staging |
|---|---|---|
| `APP_ENV` | not set (means `production`) | `staging`. If it's missing, staging refuses to start (it spots `STAGING_ALLOWED_RECIPIENTS` or "staging" in the Render service name), so it can't act as the live till by mistake. |
| `STAGING_ALLOWED_RECIPIENTS` | not set | your own mobile and email, comma-separated, e.g. `07700 900123, you@example.com` |
| `DATABASE_URL` | live database | staging database |
| `ADMIN_PASSWORD`, `TILL_PASSWORD`, `SESSION_SECRET` | live values | **different** values |
| `NODE_ENV` | `production` | `production` |
| `PUBLIC_URL` | the live address (cron job only) | the staging address (cron job only) |
| Text and email keys (`TWILIO_*`, `RESEND_API_KEY`, `EMAIL_FROM`) | live keys | the same keys are fine: staging only messages `STAGING_ALLOWED_RECIPIENTS` |

## Notifications cron job on staging

`render.yaml` only reaches Render at the go-live merge, so staging's cron job is made by hand: Render → New → Cron Job, repo `barbershop-till`, branch `bookings`, region Frankfurt, build `npm install`, command `node scripts/send-notifications.js`, schedule `*/5 * * * *`. Name it with "staging" in it (e.g. `barbershop-notifications-staging`). Environment:

- `DATABASE_URL`: the staging database's internal address (the same as the staging web service)
- `APP_ENV` = `staging`, `NODE_ENV` = `production`
- `PUBLIC_URL` = `https://barbershop-staging.onrender.com` (for the links in texts)
- `STAGING_ALLOWED_RECIPIENTS`: your own mobile and email only
- the text and email keys

Without `APP_ENV=staging` the job refuses to run (its name contains "staging"), and without `PUBLIC_URL` it refuses to send.
