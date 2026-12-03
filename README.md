# Barbershop Till

A till for barbers to log cuts, tips and wax sales, with an owner admin dashboard. One database serves every shop.

- **Till** at `/`: pick a barber, then the service, tip, wax and how they paid (card, cash or Fresha), then **Log cut**. **End of day** shows totals for each barber and what the card machine and cash drawer should show, plus what was paid through Fresha.
- **Admin** at `/admin`: live day totals for each shop and all shops, the full log for any past day, history, CSV export, and management of barbers, services, prices, wax price and shop names.

## Run locally

```bash
npm install
npm start
# http://localhost:3000        till   (password: till123)
# http://localhost:3000/admin  admin  (password: admin123)
```

When `DATABASE_URL` isn't set, the app uses an embedded Postgres (PGlite) stored in `./data`, so you don't need to install a database. This is for local use only: the live app refuses to start without `DATABASE_URL`.

## Deploy on Render (about 10 minutes)

1. Push this folder to a new GitHub repo.
2. In Render, choose **New**, then **Blueprint**, and pick the repo. `render.yaml` creates the web service and a Postgres database.
3. When Render asks, set **ADMIN_PASSWORD** (for the owners) and **TILL_PASSWORD** (entered once on each shop tablet).
4. Open the URL Render gives you, go to `/admin`, rename the shops, add the barbers and set your real prices.
5. On each shop tablet, open the URL, enter the till password, pick the shop, then use **Add to Home Screen**.

**Free tier limits:**
- The free web service sleeps after 15 minutes idle, and the first load afterwards takes about a minute.
- The free Postgres database expires after 30 days.

For real use, upgrade both on Render, or point `DATABASE_URL` at Supabase or Neon and set `DATABASE_SSL=true`.

## Environment variables

With `NODE_ENV=production` (set in `render.yaml` and on staging) the app **refuses to start** if `DATABASE_URL`, `ADMIN_PASSWORD`, `TILL_PASSWORD` or `SESSION_SECRET` is missing, or if a password is still the local default (`admin123`, `till123`). The Render log says which one.

| Variable | Purpose |
|---|---|
| `NODE_ENV` | `production` on Render (live and staging). Not set locally. |
| `DATABASE_URL` | Postgres connection string. Required in production; locally, if it isn't set, the app uses PGlite. |
| `DATABASE_SSL` | Set to `true` for external hosts (Supabase, Neon, Render's external URL). |
| `ADMIN_PASSWORD` | Owner login. Required in production. |
| `TILL_PASSWORD` | Device setup password for each shop's till. Required in production. |
| `SESSION_SECRET` | Any long random string. Required in production. |
| `PGLITE_DIR` | Local only: where PGlite keeps its data (default `./data/pglite`). |
| `APP_ENV` | `production` (the default if not set) or `staging`. Staging shows an orange "STAGING" bar on every page and won't text or email anyone outside `STAGING_ALLOWED_RECIPIENTS`. The app won't start with any other value. See [docs/STAGING.md](docs/STAGING.md). |
| `STAGING_ALLOWED_RECIPIENTS` | Staging only: comma-separated mobiles and emails that staging may message, for testing (e.g. `07700 900123, you@example.com`). Everyone else's messages are only logged. |
| `TRUST_PROXY_HOPS` | Optional, default `3`: how many proxies sit in front of the app (on Render: Cloudflare, Render's load balancer and the connection itself). Used to find each client's address for the booking rate limits. If clients all seem to share one address, check `/api/public/whoami` on staging. |
| `PUBLIC_URL` | The site's address, used in the links in texts and emails (e.g. `https://barbershop-till.onrender.com`). The web service works it out on Render by itself; **the cron job needs it set**, and won't send without it in production. |
| `TWILIO_ACCOUNT_SID`, `TWILIO_AUTH_TOKEN`, `TWILIO_FROM` | Texts, from your Twilio account. `TWILIO_FROM` is the sender: a Twilio number or a name of up to 11 letters (e.g. `FadeMasters`). Or set `TWILIO_MESSAGING_SERVICE_SID` instead of `TWILIO_FROM`. Leave all empty to only log texts. |
| `RESEND_API_KEY`, `EMAIL_FROM` | Emails, from your Resend account. `EMAIL_FROM` is like `FadeMasters <bookings@yourdomain.co.uk>` on a domain verified in Resend. Leave empty to only log emails. |
| `NOTIFY_SEND_NOW` | Optional. `off` leaves all sending to the cron job instead of sending straight after a booking change (the tests set this). |

## Tests

```bash
npm test
```

This checks every database migration only adds to the database (see [docs/STAGING.md](docs/STAGING.md)), then runs the tests in `test/`. Tests use a fresh PGlite database in a temporary folder, so they never touch real data. GitHub runs them on every pull request into `main` or `bookings`.

`/api/health` answers 200 when the app and its database are working, and 503 if the database doesn't answer within 3 seconds. Render uses it to decide whether a deploy is healthy.

## Database changes (migrations)

The database layout lives in numbered SQL files in `migrations/` (`001_till.sql`, `002_bookings.sql`, ...). On start, the app runs any it hasn't run before, in number order, and records each one in the `schema_migrations` table. Each file runs in a transaction: if it fails, none of it is applied and the app doesn't start, so Render keeps the previous version running.

- `001_till.sql` is the till's original layout. The live database already had it, so it's written to be safe to run again.
- Never edit a file that has been applied; add a new numbered file instead. (The app warns in the log if an applied file has changed.)
- Migrations must only add to the database, so the live till keeps working. `npm test` checks this.

## How the numbers work

- **Total** = cut price + tip + wax.
- **Card**, **Cash** and **Fresha** split each entry's whole total by how the customer paid. Card and Cash are what the card machine and cash drawer should show; Fresha is money taken through the Fresha app.
- **"50% of cuts"** is each barber's commission on cut prices only. Tips and wax are shown separately. Each barber's rate is set in Admin, and each entry stores the rate in place at the time.
- **Voiding** never deletes an entry. Voided entries stay in the log, crossed out, and are left out of totals. Barbers can only void today's entries. Owners can void or restore any entry.
- Days are counted in UK time (Europe/London).

## Data model

`shops`, `barbers` (home shop and commission rate), `services` (prices for each shop), `settings` (wax price), `schema_migrations` (which migrations have run), and `till_entries` (shop, barber, service, price, tip, wax, payment method, commission rate, voided).

Each entry stores the shop it was logged at, so barbers covering at the other shop are counted correctly. This is the base for weekly wages and bookings later.

Bookings (from `migrations/002_bookings.sql`):

- `services` also has `duration_mins`, `buffer_mins` (clean-up gap after) and `bookable_online` (Hair Wax isn't).
- `barber_shops`: which shops each barber works at. `working_hours`: weekly hours per barber per shop (weekday 0 = Sunday, minutes from midnight, UK time). `time_off`: holidays and blocks.
- `clients`: name, mobile (`+44...`, unique), email, notes, marketing opt-in, no-show count.
- `bookings`: shop, barber, client, service, who it's for, start and end, price, status (booked, arrived, completed, cancelled, no-show), channel (online, phone, walk-in), a secret `manage_token` for the client's link, and `checkout_id` grouping bookings made together. **The database itself refuses two overlapping bookings for one barber** unless one is cancelled or a no-show.
- `holds`: basket items held for 10 minutes during online booking.
- `booking_events`: every change to a booking, who made it and when. `notifications`: texts and emails to send.
- `till_entries.booking_id`: the booking a till entry came from (empty for walk-ins).

All booking changes go through `lib/bookings.js` (`createBooking`, `moveBooking`, `setStatus`), which checks the time is free under a per-barber lock and writes a `booking_events` row in the same transaction.

Free times come from `lib/availability.js`: `freeStarts` for online booking, `deskStarts` for the front desk, and `anyBarber` for "anyone". Start times are every 15 minutes inside the barber's working hours (UK time, correct across the clock changes), and leave out time off, bookings, other clients' basket holds and each service's clean-up gap. Online booking also needs a minimum notice and stays within a booking window, both in the `settings` table:

| Setting | Default | Meaning |
| --- | --- | --- |
| `min_notice_mins` | 30 | How soon a client can book online, in minutes from now |
| `booking_window_days` | 28 | How many days ahead a client can book online |

The front desk has neither limit, but can't book in the past.

In `/admin`, **Rota & time off** sets which shops each barber works at, their weekly hours at each shop, and holidays or blocks, and has a "Check free times" box showing what clients online and the front desk would be offered. Saving new hours applies from today; the old hours are kept with an end date (`working_hours.valid_to`). Removing time off marks it cancelled (`time_off.cancelled_at`, migration 003) rather than deleting it. **Services & prices** sets each service's length, clean-up time and whether it can be booked online. **Shops & settings** has the online booking settings above and `reminder_hours` (default 24) for reminder texts.

### Public booking API (`/api/public`, no login)

Used by the booking pages (`lib/public-api.js`, rules in `lib/public-booking.js`):

| Route | What it does |
| --- | --- |
| `GET shops`, `GET barbers?shop=`, `GET services?shop=` | What can be booked online (services with "Book online" ticked) |
| `GET availability?shop&barber=<id or any>&service&from&days` | Free start times per day (up to 14 days) |
| `POST holds` / `DELETE holds/:id?basket=` | Hold a time for 10 minutes in a basket (up to 5 items), or take one out |
| `POST checkout` | Book every item in the basket, or none: if a time has gone, says which items so the client can choose again |
| `GET manage/:token`, `POST manage/:token` | The client's link: see the bookings, cancel one, or move one to another free time |

Each IP address can make 120 reads and 20 changes a minute. The checkout form has a hidden `website` field that people never see; if it's filled in, the request is refused.

### Booking pages

- `/book`: clients book online (phone first). `/book/hale` and `/book/bramhall` open with that shop chosen; the shop is matched by its name, so keep the names in admin as they are or update links if you rename a shop.
- `/b/<link>`: the page each client's text links to, to see their bookings, change a time (same barber and shop) or cancel.

A client's name, mobile and email are remembered **on their own phone** after they book (not looked up by mobile number, which would show anyone's details to whoever typed their number). "Not you?" forgets them.

### Texts and emails

`lib/notify.js` sends, by text and (if the client gave one) email:

- **Confirmation**: straight after booking online, one message listing everything booked together.
- **Reminder**: 24 hours before each booking (`reminder_hours` in Shops & settings; changing it moves reminders not yet sent). None if it was booked closer than that.
- **Moved** and **cancelled**: when a booking is moved or cancelled, from the client's link or by the shop.

Every message has the client's link to change or cancel. No marketing messages are sent. Changes queue messages in the `notifications` table; the web service sends them straight away and the `barbershop-notifications` cron job (every 5 minutes, `node scripts/send-notifications.js`) sends reminders and tries failures again (up to 3 retries after the first try, then marked `failed`). Each row keeps the text that was sent and who it went to.
