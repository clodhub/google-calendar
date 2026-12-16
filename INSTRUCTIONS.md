# Google calendar instructions

## For the agent
Select this component for the calendar slot when the owner keeps the shop's bookings in Google Calendar; the recipe's calendar job chooses it as the profile `google`. Set `privateKey` to the owner's secret reference for the service account's private key; the server reads the key from the variable `privateKeyVariable` names (`GOOGLE_PRIVATE_KEY` by default) and the service account's email address from the one `clientEmailVariable` names (`GOOGLE_SERVICE_ACCOUNT_EMAIL`). Connect the records store to the optional `records` port so the shop keeps its own copy of the bookings. Ask for the Google calendar ids reservations books into and checks.

- Select package `pkg:clod/com.clodhub/google-calendar` at the version declared in `component.json`.
- Pass canonical instant strings and persist an immutable `clientReference` before creation. Reuse its exact payload after uncertain outcomes; only an active result authorizes confirmation.
- Google controls deleted-event retention. Never retry creation after recording deletion intent; repeat deletion until absence is confirmed.
- Settings to configure:
  - `clientEmailVariable` (string, environment; optional; default `GOOGLE_SERVICE_ACCOUNT_EMAIL`)
  - `privateKeyVariable` (string, environment; optional; default `GOOGLE_PRIVATE_KEY`)
  - `privateKey` (string, identifier; optional; secret, supplied only by reference)
  - `colour` (string, identifier; optional; default `c9`)
  - `collection` (string, identifier; optional; default `calendarEvents`)
- Connect the provided `calendar` (com.clodhub/calendar 1.1.0) to the consumer that needs it.
- Connect `records` from the records slot. It is optional: without it no copies are kept, and busy times, bookings and deletions work the same.
- Secrets are given by reference (`secretRef`) only, never by value.

## For the developer
In Google Cloud: create a project, enable the Google Calendar API, create a service account and add a JSON key. Put the key file's `client_email` in `GOOGLE_SERVICE_ACCOUNT_EMAIL` and its `private_key` in `GOOGLE_PRIVATE_KEY` (as the file has it; `\n` for line breaks is fine). In Google Calendar, share each calendar the shop uses with the service account's address with permission to make changes to events, and copy each calendar's id from its settings (Integrate calendar). To check it works: with the variables set, `await createCalendar().busy({ calendars: [id], from, to })` gives a list, not null; null means the log says why.

## How to check
From the component directory:

- `node --test tests/web.test.ts` (web, required-local; tools: node 26.5)
- The calendar class's own suite runs in review: `node classes/calendar-class/check.mjs` (simulated mode).
- `python3 -m clod review <digest> --store STORE --policy POLICY --trusted --allow-network` runs the packaged checks.
