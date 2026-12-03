# Booking system: Claude Code build plan

Dec 2, 2026 · @karo

## How to use this plan

Run the steps in order in Claude Code, inside the barbershop-till repo, one step per session. Each step has a goal, a prompt to paste in, and a "done when" check you verify yourself before moving on. Go-live is 1 January 2027 with a code freeze on 28 December.

For every step:

1. Start from the `bookings` branch, never `main`: `git checkout bookings && git pull`, then `git checkout -b step-NN-short-name`.
2. Paste the prompt in plan mode (Shift+Tab) first. Read the plan, correct anything wrong, then let it build.
3. Claude Code runs `npm test` and checks the change locally (`npm run dev`).
4. Claude Code opens a pull request **into `bookings`** (so GitHub runs the tests), reviews its own changes, fixes what the review finds, and merges it once the tests pass. You don't review the diff. Render deploys `bookings` to the staging site only; check the change there.
5. Tick the step off and note anything left over at the bottom of the step.

`main` is the live till and stays untouched until the go-live merge. If the till needs a fix before then, fix it on `main` as usual, then run `git checkout bookings && git merge main` so the booking work has it too.

If a step is too big for one session, ask Claude Code to split it and finish one half before starting the other. If you fall behind, the steps marked *after launch* can move to January; nothing else can.

## Step 0: set up the repo (30 minutes)

Give Claude Code the context once, in a `CLAUDE.md` file at the repo root, so every session follows the same rules. Also add the demo files (`public/booking-demo.html`, `.css`, `.js`) so it can copy the screens rather than reinvent them.

**Do it yourself:**

- [ ] Pull the latest main and create the `step-00-setup` branch.
- [ ] Add the three demo files to `public/`.
- [ ] Export the booking plan doc (plan and data model) to Markdown and save it as `docs/booking-plan.md`.
- [ ] Create `CLAUDE.md` with the text below. Also export this doc to Markdown as docs/build-steps.md (re-export it whenever you change a step). Commit and merge.

```markdown
# barbershop-till

Till, owner admin and (from Jan 2027) online bookings for FadeMasters Bramhall (shop 1) and Hale (shop 2). Real business, live from 1 Jan 2027. The owner must be able to run it without a developer.

## Stack (keep it this simple)
- Node 22 + Express 5, plain HTML/CSS/JS in public/. No frameworks, no build step, no TypeScript.
- Postgres (Render, Frankfurt). PGlite only for local dev and tests.
- Look and feel: reuse public/styles.css. Screens to copy: public/booking-demo.*
- Plan and data model: docs/booking-plan.md
- Build steps: docs/build-steps.md. Do one step per session. Where a step and booking-plan.md differ, the step wins.

## Rules
- Money in integer pence. Times as timestamptz in UTC; show and count days in Europe/London.
- Every schema change is a new numbered file in migrations/. Never edit an old migration.
- Never delete business data: cancel, void or deactivate instead.
- Double-booking is prevented by the database (exclusion constraint), not only in JS.
- Every booking change writes a row to booking_events.
- Parameterised SQL only. Escape all user text before it goes into HTML (esc() in common.js).
- No secrets in code. Config comes from environment variables, documented in README.
- Add or update tests (node:test) with every change; npm test must pass.
- Keep dependencies minimal; ask before adding one.
- Small commits on a feature branch. Never push to main.
- Plain English in the UI and README. UK spelling.
```

**Done when:** Claude Code can answer "what are the rules for this repo?" correctly in a fresh session.

### Step 0b: bookings branch and staging site (1–2 hours)

All booking work is built and tested on a separate staging site with its own copy of the live database. The live till and its data are not touched until the go-live merge, which you rehearse first.

**Do it yourself in Render first:**

- [ ] Upgrade the live web service and live database (`barbershop-db`) to paid plans now, by hand in Render. Free databases have no point-in-time recovery and expire after 30 days, and doing it now means the paid plans in `render.yaml` (Step 12) change nothing on go-live night.
- [ ] Make a staging database from a copy of live: open barbershop-db → Recovery → Point-in-Time Recovery → restore to now, named `barbershop-db-staging`, region Frankfurt. This creates a new database and leaves live as it is.
- [ ] Note its internal connection string. You will need it when you create the staging service after the Claude Code step.

**Then paste into Claude Code (on `main`, branch `step-0b-staging`):**

```text
Read CLAUDE.md. We are setting up a safe way to build the booking system without touching the live till or its database.

1. Don't create the bookings branch yourself: I'll create it from main once this pull request is merged, so it includes these changes. From then on every feature branch starts from bookings and every pull request targets bookings, never main, until go-live.
2. Add an APP_ENV environment variable (production or staging). When APP_ENV=staging:
   - every page (till, admin, booking, desk) shows a fixed orange banner "STAGING: test copy, not the live system";
   - lib/notify.js (or, until it exists, a guard at the top of any code that sends messages) never sends real SMS or email. Messages are logged instead, unless the recipient is in STAGING_ALLOWED_RECIPIENTS (comma-separated, for testing on your own phone). The staging database is a copy of live, so it holds real client numbers.
3. Add scripts/check-migrations.js and run it as part of npm test. It fails if any migration file contains DROP, RENAME, TRUNCATE, ALTER COLUMN ... TYPE, DELETE or UPDATE on existing tables, unless the line ends with a comment "-- allowed: <reason>". (Step 1 will move today's schema into migrations/001_till.sql; its existing DROP CONSTRAINT and ADD CONSTRAINT lines will carry that comment.) It must ignore SQL comments and the ON DELETE / ON UPDATE clauses of foreign keys, so ordinary references don't trip it; test both. Migrations for bookings must only add new tables, new nullable or defaulted columns, and indexes, so the live till keeps working whether the booking code is deployed or not.
4. Add a GitHub Action that runs npm test on every pull request to main or bookings.
5. Add to CLAUDE.md: the branch rules from point 1, the additive-only migration rule from point 3, and "never connect to or run scripts against the live database; use staging or local PGlite".
6. Add docs/STAGING.md explaining in plain English: what staging is, how to refresh its data from live (Render point-in-time recovery into a new database, then swap DATABASE_URL), how to bring till fixes from main into bookings (git merge main), and the go-live merge steps.
Open the pull request for this step into main: it only adds safety checks and docs, with no change to how the live till behaves (APP_ENV defaults to production).
```

**Once that pull request is merged, create the branch:**

```text
git checkout main && git pull
git checkout -b bookings
git push -u origin bookings
```

**Then in Render again:**

- [ ] New → Web Service from the same repo, branch `bookings`, name `barbershop-staging`, Frankfurt, same build and start commands as the till.
- [ ] Environment variables: `DATABASE_URL` = the staging database's internal URL, `APP_ENV=staging`, `NODE_ENV=production`, and new `ADMIN_PASSWORD`, `TILL_PASSWORD` and `SESSION_SECRET` that are different from live.
- [ ] Don't put the staging address on any shop tablet.

**Done when:** the staging address shows the orange banner and yesterday's real till entries; a test cut logged on staging doesn't appear in the live admin; and `npm test` fails if you add a `DROP TABLE` line to a test migration.

## Week 1 (1–7 Dec): foundations

By the end of the week the database holds everything bookings need, can't double-book, and can say which times are free. No customer sees anything yet.

### Step 1: tests, migrations and database safety

```text
Read CLAUDE.md and docs/booking-plan.md first.

1. Add a test setup using node:test (npm test). Tests run against a fresh PGlite database in a temp folder, so they never touch real data.
2. Replace the single SCHEMA string in db.js with numbered SQL migrations in migrations/ (001_till.sql holding today's schema exactly; it must be safe to run on the live database, which already has these tables, so keep IF NOT EXISTS everywhere and mark the existing DROP CONSTRAINT and ADD CONSTRAINT lines "-- allowed: existing till schema"). Track applied files in a schema_migrations table and run any new ones on start, inside a transaction. Existing production data must be untouched.
3. In production (NODE_ENV=production) the app must refuse to start if DATABASE_URL is missing, instead of falling back to PGlite. Same for ADMIN_PASSWORD, TILL_PASSWORD and SESSION_SECRET: no default passwords in production.
4. /api/health should also check the database answers (SELECT 1) and return 503 if not.
5. Set NODE_ENV=production in render.yaml.
Write tests for the migration runner and the startup checks. Update the README.
```

**Done when:** `npm test` passes; the app starts locally with PGlite; with `NODE_ENV=production` and no `DATABASE_URL` it exits with a clear message; the till on the staging site still works after deploy.

### Step 2: booking tables

```text
Add migration 002_bookings.sql for the booking system in docs/booking-plan.md:
- Rename shops 1 and 2 to Bramhall and Hale (only if they still have the default names); mark that UPDATE line "-- allowed: rename default shop names".
- services: add duration_mins (default 30), buffer_mins (default 0), bookable_online (default true). Hair Wax is not bookable; mark that UPDATE line "-- allowed: Hair Wax is not bookable". Everything else in this migration only adds.
- barber_shops (barber_id, shop_id) so a barber can work at either shop; fill it from barbers.shop_id.
- working_hours (barber_id, shop_id, weekday 0-6, start_min, end_min, valid_from, valid_to).
- time_off (barber_id, starts_at, ends_at, reason).
- clients (name, mobile unique in +44 format, email, notes, marketing_opt_in, source, no_show_count, created_at).
- bookings (shop_id, barber_id, client_id, service_id, for_name, starts_at, ends_at, price_pence, status booked/arrived/completed/cancelled/noshow, channel online/phone/walkin, notes, manage_token unique, created_by, created_at). Enable btree_gist and add an EXCLUDE constraint so the same barber can't have two overlapping bookings unless one is cancelled or a no-show.
- holds (barber_id, starts_at, ends_at, basket_id, expires_at) for basket items, with the same overlap rule against bookings checked in code. Take pg_advisory_xact_lock(barber_id) whenever a hold or booking is created or moved, so two requests can't both pass the check.
- booking_events (booking_id, at, actor, action, details jsonb).
- notifications (booking_id, kind, channel, send_at, sent_at, status, error).
- till_entries: add booking_id (nullable).
Check btree_gist works in PGlite and say so if it doesn't. Add lib/bookings.js with createBooking, moveBooking, setStatus, each writing a booking_events row in the same transaction. Tests: two overlapping bookings for one barber fail at the database; cancelled ones don't block.
```

**Done when:** the overlap test fails at the database, not just in JS, and the migration runs cleanly on the staging site, which holds a copy of the live data.

### Step 3: availability engine

```text
Create lib/availability.js with pure functions (no Express) and thorough tests:
- freeStarts({barberId, shopId, date, serviceId, now, ignoreBookingId}) returns start times every 15 minutes inside working hours, minus time off, bookings that hold time (not cancelled/no-show), unexpired holds, each service's buffer, and the 30-minute minimum notice for online bookings. Booking window: 28 days ahead (setting).
- anyBarber({shopId, date, serviceId, start}) picks the free barber with the fewest bookings that day.
- deskStarts(...) is the same but without minimum notice, for the front desk.
All times are Europe/London. Tests must cover the clock changes (28 Mar 2027 and 31 Oct 2027), back-to-back bookings, buffers, a barber off that day, time off across midnight, and a booking that ends exactly when another starts.
```

**Done when:** all availability tests pass, including both clock-change days.

### Step 4: admin for hours, time off and durations

```text
In /admin add:
- Services: duration and buffer fields, and a "bookable online" switch.
- Barbers: which shops they work at, and a weekly working-hours grid per shop.
- Time off: add/remove holidays and blocks for any barber.
- Settings: minimum notice, booking window (days), reminder hours before.
Follow the existing admin.html / admin.js style. API routes under /api/admin with tests.
```

**Done when:** you can set your own real rota and a holiday, and Step 3's function returns the right free times for it.

## Week 2 (8–14 Dec): customers can book

By the end of the week a customer can book several appointments from a phone, get a text and email, and change or cancel from the link.

### Step 5: public booking API and basket holds

```text
Add public routes under /api/public (no login), using lib/availability.js and lib/bookings.js:
- GET shops, barbers (per shop), services (bookable only).
- GET availability?shop&barber|any&service&from&days returns free start times per day.
- POST holds: hold one basket item for 10 minutes (returns basket_id). DELETE holds/:id. Expired holds are ignored everywhere and cleaned up.
- POST checkout {basket_id, name, mobile, email, notes, marketing_opt_in, items with for_name}: normalise mobile to +44, find or create the client by mobile, then create every booking in one transaction. If any item is no longer free, create none and return which items failed so the page can ask for new times.
- GET/POST manage/:token: view the bookings made in that checkout, cancel one, or move one to a new free time.
Protect the public routes: rate limit by IP (small in-memory limiter, no new dependency unless needed), a hidden honeypot field, and max 5 items per basket. Tests for each route, including two checkouts racing for the same slot.
```

**Done when:** the race test shows exactly one checkout wins, and the other gets a clear "that time has gone" error.

### Step 6: customer booking pages

```text
Build public/book.html + book.js from the customer half of public/booking-demo.js, calling /api/public instead of sample data. Keep the same steps: shop and barber, service, time, basket with "who's it for", details, confirmation. Phone first, works one-handed, 44px tap targets, 16px inputs. Route /book and /book/bramhall, /book/hale (pre-selects the shop). Returning clients: when a known mobile is entered, fill in name and email. Clear messages for: no free times, slot gone at checkout, network error. Add a short privacy note (what we store and why) under the form.
Then build public/manage.html for /b/:token (view, change time, cancel).
```

**Done when:** you can book two appointments on your own phone over mobile data, see them in the database, then move one and cancel the other from the link.

### Step 7: confirmations and reminders

```text
Add lib/notify.js with one function per message (confirmation, reminder, moved, cancelled) and providers behind it: SMS and email, chosen by environment variables. With no provider keys set, log messages to the console instead of sending (dev and tests).
Queue messages in the notifications table when bookings change. Add scripts/send-notifications.js that sends anything due and retries failures up to 3 times, and a Render cron job in render.yaml running it every 5 minutes. Reminders go 24 hours before (skip if booked less than 24 hours ahead). One confirmation per checkout listing every booking. Every message includes the manage link. No marketing messages. Tests with a fake provider.
```

**Do it yourself in Render:** the cron job in `render.yaml` only reaches Render at the go-live merge, so add one to staging by hand: New → Cron Job, branch `bookings`, command `node scripts/send-notifications.js`, every 5 minutes, with the staging service's `DATABASE_URL`, `APP_ENV=staging`, `NODE_ENV=production`, `PUBLIC_URL` set to the staging address, the SMS and email keys, and `STAGING_ALLOWED_RECIPIENTS` set to your own mobile and email only (details in docs/STAGING.md).

**Done when:** a booking made on your phone on staging sends you a real text and email, and a reminder arrives the day before. Needs the SMS and email accounts set up in the business's name first.

## Week 3 (15–21 Dec): the shop runs on it

By the end of the week the front desk can run a full day from the diary, every cut goes through the till from its booking, and Fresha's data can be loaded.

### Step 8: front-desk diary

```text
Build public/desk.html + desk.js from the front-desk half of public/booking-demo.js, using the till login (shop tablet) and new routes under /api/desk:
- Day view per shop: a column per barber, 15-minute rows, a now-line, off/time-off shading, status colours, day summary.
- Tap an empty slot: new phone booking (search clients by name or mobile, or add one). Walk-in button: the barber who can start soonest.
- Tap a booking: arrived, no-show, cancel, move (any time inside hours, no minimum notice), client notes and history.
- Refresh the diary every 30 seconds so online bookings appear without reloading.
Every action goes through lib/bookings.js and writes booking_events with actor "desk". Moves and cancels queue the client text. Add a "Bookings" link to the till's top bar.
```

**Done when:** you can run a full pretend day on the Bramhall tablet: phone bookings, walk-ins, a move, a no-show, and an online booking from your phone appears within 30 seconds.

### Step 9: booking to till in one tap

```text
From an arrived booking, "Open in till" opens the till's log screen with barber, service and price filled in (till.html?booking=ID). Logging the cut saves till_entries.booking_id and marks the booking completed in the same transaction. Voiding that till entry puts the booking back to arrived. A booking can only be logged once. Walk-ins without a booking still work exactly as now. Tests for each case.
```

**Done when:** a booking goes booked → arrived → logged in the till, and End of day totals are unchanged from today's behaviour.

### Step 10: Fresha import scripts

```text
Add scripts/import-fresha.js with three modes: services, clients, bookings. Input is Fresha's CSV export.
- Read the header row and map columns by name; print the mapping and stop if a required column is missing. Fresha doesn't document its columns, so never assume positions.
- Clients: normalise mobiles to +44, dedupe by mobile then email, keep the marketing preference as exported (blank = not opted in), tag source=fresha_import and a batch id.
- Bookings: only future ones; match barber and service by name, report anything unmatched instead of guessing.
- --dry-run prints counts and problems and writes nothing. Re-running is safe (no duplicates).
Tests with a small made-up CSV, including messy mobiles and duplicates.
```

**Done when:** a dry run against the real exports, on a scratch copy of the database, reports zero unmatched barbers and services.

### Step 11: owner logins and reports (*after launch* if short of time)

```text
Replace the single admin password with individual logins for each owner and admin (users table, hashed passwords with crypto.scrypt, sessions that expire after 30 days, logout). Keep the till's shop-device password as it is. Then add an admin Bookings report: bookings, no-shows, cancellations and online vs phone vs walk-in, per barber and shop, by week.
```

**Done when:** each owner has their own login, and the old shared password no longer opens admin.

## Week 4 (22–28 Dec): make it safe to leave

By 28 December the system is tested end to end, watched, backed up and documented, and the owners have tried it. After the freeze, only fixes for real bugs.

### Step 12: running costs, backups and alerts

```text
Update render.yaml for production: paid plans for the web service and database (Frankfurt), matching the plans already set by hand in Render in Step 0b so nothing changes at the go-live merge, NODE_ENV=production, autoDeploy from main only, the notifications cron job from Step 7.
Add scripts/backup.js and a weekly Render cron job: pg_dump the database, gzip it and upload it to storage owned by the business (S3-compatible bucket, keys and a folder prefix such as live/ or staging/ from env vars), keeping the last 12 weeks per prefix. Check pg_dump is available in the cron environment and its version matches the database; if not, use a Docker-based cron job.
Add error alerts: if the notification job fails 3 runs in a row, or the app logs an unhandled error, email the owners and Karo (reuse lib/notify.js, max one alert per hour).
Document every environment variable in the README.
```

**Do it yourself in Render:** as in Step 7, add the backup job to staging by hand (New → Cron Job, branch `bookings`, staging's `DATABASE_URL`, the bucket keys, prefix `staging/`), and point the staging service's alert emails at yourself only.

**Done when:** a staging backup file appears in the business's bucket, you restore it into a scratch database and the data is all there, and a forced error sends one alert email. Also set up a free uptime monitor on `/api/health` that emails the owners.

### Step 13: end-to-end tests

```text
Add Playwright as a dev dependency with tests in e2e/ that run against a local server on a fresh PGlite database seeded with Bramhall, Hale, the six barbers, real services and hours:
1. Customer books two items in a basket on a phone-sized screen and confirms.
2. Two browsers race for the same slot; one gets "that time has gone".
3. Customer moves and cancels from the manage link.
4. Front desk: phone booking, walk-in, arrived, open in till, log cut, check End of day.
5. No-show and cancel from the desk.
Add npm run e2e and run it in a GitHub Action on every pull request together with npm test.
```

**Done when:** all five pass locally and in GitHub Actions.

### Step 14: runbook, owner trial and freeze

```text
Write docs/RUNBOOK.md for the owners in plain English (no code): how to add or remove a barber, change prices and hours, add a holiday, what to do if the site is down, how a backup is restored and who can do it, where every account lives and who pays, and what each alert email means. Keep it to two pages.
```

- [ ] 22–24 Dec: owners and front desk use it with test bookings on the staging site (test client names start with "TEST").
- [ ] Fix what they find.
- [ ] 28 Dec: code freeze. Tag the release `v1.0.0`.

## Go-live (29 Dec – 1 Jan) and the dates around it

No new code after the freeze; this part is running the scripts and switching over. Do it with an owner present.

**Before the freeze**

- [ ] Around 15 Dec: send Fresha 30 days' written notice, so it ends about 14 Jan, after a two-week overlap.
- [ ] By 21 Dec: SMS, email, Render, storage and domain accounts are in the business's name with its card on file.
- [ ] By 21 Dec: owners confirm real working hours and services and their durations in admin.

**29–30 Dec: rehearsal**

- [ ] Refresh staging with a new copy of live (docs/STAGING.md), let `bookings` deploy to it, and check the migrations run cleanly and the till's history and End of day totals are unchanged. This is the go-live merge, rehearsed.
- [ ] Export clients, services and future bookings from Fresha.
- [ ] Run Step 10's import with `--dry-run` on staging; fix every reported problem.
- [ ] Run it for real on staging and check 10 random clients and 10 random bookings against Fresha.

**31 Dec, evening, after both shops have closed** (the till must not be in use while this runs)

- [ ] Make a manual backup of the live database and note the time (for point-in-time recovery).
- [ ] Open a pull request from `bookings` into `main`, check it's the version tested on staging, and merge it. Render deploys it to live and the new tables are added.
- [ ] Check `/api/health`, log a test cut in the live till and void it, and check End of day still matches. If anything is wrong: redeploy the previous version in Render and, only if data was damaged, restore the database to the time noted above.
- [ ] Check the cron jobs from `render.yaml` (notifications every 5 minutes, weekly backup) now exist in Render for live, with live's environment variables, backup prefix `live/` and the owners' alert emails. If the blueprint didn't create them, add them by hand. Run the backup job once by hand and check a `live/` file appears in the bucket.
- [ ] Turn off online booking in Fresha.
- [ ] Take a fresh export and run the import on the live database (dry run first).
- [ ] Check tomorrow's diary for both shops against Fresha, booking by booking.
- [ ] Make another manual backup.

**1 Jan: go live**

- [ ] Put the booking link on Google Business profiles, Instagram and the website: `/book/bramhall` and `/book/hale`.
- [ ] Send one service text to clients with future bookings: their booking is unchanged, and here is the link to manage it.
- [ ] Make a test booking from a phone and cancel it.
- [ ] Check the uptime monitor and alerts are on.

**First two weeks**

- [ ] Check the diaries and notification log every morning.
- [ ] Keep Fresha open read-only to look things up until about 14 Jan; download all its data before access ends.
- [ ] Once the last Fresha-paid appointment has passed, remove the Fresha payment button from the till (past entries keep it).
- [ ] Do Step 11 if it was moved to after launch.
- [ ] After two quiet weeks: delete the staging service and database, and from then on work on `main` with feature branches.
