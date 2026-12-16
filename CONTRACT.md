# Google calendar component

## Purpose and facilities
The web shop books appointments into calendars and asks them which times are taken. This component keeps the bookings in the owner's Google calendars, as the source did. It signs in as a Google Cloud service account (a JSON Web Token signed RS256 with WebCrypto, exchanged for an access token that it keeps until a minute before it expires or Google refuses it) and calls the Google Calendar API with `fetch`: free/busy for `busy`, events insert for `createEvent`, in the event colour the `colour` setting names, and events delete for `deleteEvent`. Calendars are Google calendar ids. Given a records store, it also keeps a copy of each event it makes, in the document shape records-calendar keeps (`interfaces/calendar-event.schema.json`, with Google's event id and calendar id), so the shop has its own list of bookings and can move to records-calendar with them; busy times always come from Google. It implements the calendar class; `simulate: true` keeps events in the process and calls nothing.

Facilities: `calendar` (Busy times of Google calendars, new events and deletions through the Google Calendar API, signed in as a service account); `event-copies` (A copy of each event the shop makes, kept in its records store in the calendar class's event document shape).

## User inputs
`clientEmailVariable` and `privateKeyVariable` name the environment variables that hold the service account's email address and its private key (the PEM text of the key file's `private_key`; line breaks may be written as `\n`). `privateKey` is the reference to that key as a secret; the code reads the key itself from the variable `privateKeyVariable` names. `colour` is the event colour: `c1` to `c11` for Google's event colour ids 1 to 11 (default `c9`, the source's colour 9), or `none` for the calendar's own colour. `collection` names the records collection for the copies (default `calendarEvents`, as in records-calendar).

- `clientEmailVariable` (string, environment; optional; default `GOOGLE_SERVICE_ACCOUNT_EMAIL`)
- `privateKeyVariable` (string, environment; optional; default `GOOGLE_PRIVATE_KEY`)
- `privateKey` (string, identifier; optional; secret, supplied only by reference)
- `colour` (string, identifier; optional; default `c9`)
- `collection` (string, identifier; optional; default `calendarEvents`)

## Artefacts and dependencies
`component.json` maps every `implementation/` source into `components/google-calendar/`:

- `implementation/server/auth.ts` -> `components/google-calendar/server/auth.ts`
- `implementation/server/calendar.ts` -> `components/google-calendar/server/calendar.ts`
- `implementation/server/recovery.ts` -> `components/google-calendar/server/recovery.ts`
- `implementation/server/index.ts` -> `components/google-calendar/server/index.ts`
- `implementation/server/settings.ts` -> `components/google-calendar/server/settings.ts`

Dependencies: none.
`tools.lock.json` pins verification tools: node 26.5. Licence: `Apache-2.0` (`LICENCE`, `NOTICE`).

## Provided interfaces
- `interfaces/calendar.json` defines `calendar` (com.clodhub/calendar) version 1.1.0.

## Required interfaces
- `records` (com.clodhub/records) version 1.0.0, supplied by the recipe or application (optional; may stay unconnected).

## Integration
Date arguments and stored instants use `YYYY-MM-DDTHH:mm:ss.sssZ` in Coordinated Universal Time. Persist `clientReference` and the event before creation. The provider derives a stable Google event identifier and stores a payload fingerprint; a duplicate resolves that event, while changed active payloads throw `CalendarConflictError` with code `CONFLICT`. Results include `status: active|deleted`; only active events authorize confirmation. Google controls deleted-event retention, so a workflow must not repeat creation after recording deletion intent. Repeated deletion returns true when absence is confirmed. Unavailable calendars, malformed availability and per-calendar errors return unknown, never free capacity. Requests time out after ten seconds. Records copies are optional projections, not the availability authority.

## Visual definition and connected examples
`visual/definition.json` maps its ports to the provided and required interfaces. `visual/examples/connected.json` connects the component to an illustrative application consumer. Both image formats and a text description are retained under `visual/output/`.

## Infrastructure
A Google account with the shop's calendars, and a Google Cloud project with the Google Calendar API enabled and a service account with a JSON key; each calendar is shared with the service account's address with permission to make changes to events. The Calendar API's Standard Tier has no charge and allows 10,000 requests a minute per project and 600 a minute per user per project; the service account is the one user (https://developers.google.com/workspace/calendar/api/guides/quotas, read on 2026-11-26). Each availability check is one free/busy request, each booking one insert and each cancellation one delete, plus at most one token request an hour per server process. The copies need the records store's space, about half a kilobyte an event.

## Verification
Verification commands are declared in `component.json`; no tests or reviews were run for these changes.

- `node --test tests/web.test.ts` (web, required-local; tools: node 26.5)

## Scenarios and presentation
A shop that already plans its days in Google Calendar takes online bookings into its room calendar; a service booked by phone and entered in Google by hand blocks that time online too. Home visits book into a second calendar for travel. The owner later moves to records-calendar without an outside account, and the copies come along as its events.

## Updates and removal
Copies follow `interfaces/calendar-event.schema.json`, including canonical instant strings and creation references. Removing the component leaves Google events and records copies intact.
