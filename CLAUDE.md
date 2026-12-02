# barbershop-till

Till, owner admin and (from Jan 2027) online bookings for FadeMasters Bramhall (shop 1) and Hale (shop 2). Real business, live from 1 Jan 2027. The owner must be able to run it without a developer.

## Stack (keep it this simple)
- Node 22 + Express 5, plain HTML/CSS/JS in public/. No frameworks, no build step, no TypeScript.
- Postgres (Render, Frankfurt). PGlite only for local dev and tests.
- Look and feel: reuse public/styles.css. Screens to copy: public/booking-demo.*
- Plan and data model: docs/booking-plan.md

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
- The till is in live use. main deploys to staging only; the live till deploys from the `live` branch. Never push to `live`: Karo releases it after the shops close, once the change works on staging.
- Changes must not break the till: existing till and admin screens, routes and data keep working exactly as before unless the step says otherwise. Migrations must be safe to run on the live database while it's in use.
- Plain English in the UI and README. UK spelling.
