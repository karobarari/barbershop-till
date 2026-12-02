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

## Branches and staging (until go-live)
- main is the live till. It stays untouched until the go-live merge, apart from urgent till fixes.
- All booking work goes into the `bookings` branch, which deploys to the staging site. Every feature branch starts from `bookings` and every pull request targets `bookings`, never main. Never push directly to `bookings` or main.
- Karo doesn't review pull requests into `bookings`. For each step: open the pull request into `bookings`, review it yourself (code-review), fix what it finds, and merge it once npm test passes on GitHub. Then give a short plain-English summary of what changed and what to check on staging.
- Pull requests into main deploy the live till. Only Karo merges them, after the shops close; give him a plain-English summary, not a diff.
- Never connect to or run scripts against the live database. Use staging or local PGlite.
- Migrations only add: new tables, new nullable or defaulted columns, and indexes. No DROP, RENAME, TRUNCATE, DELETE, UPDATE, ALTER COLUMN ... TYPE, SET NOT NULL or CREATE OR REPLACE, and on tables that may already exist no ADD CONSTRAINT, no new column with its own CHECK/REFERENCES/UNIQUE, and no NOT NULL column without a DEFAULT, unless the line (or the statement's last line) ends with "-- allowed: <reason>" and the step asks for it. scripts/check-migrations.js enforces this in npm test.
- APP_ENV is production (default) or staging. Staging holds a copy of live data with real client numbers: any code that sends a text or email must check canSendTo() from lib/env.js first and log the message instead when it returns false.
- Staging and process: docs/STAGING.md
