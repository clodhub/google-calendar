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
- `implementation/server/index.ts` -> `components/google-calendar/server/index.ts`
- `implementation/server/settings.ts` -> `components/google-calendar/server/settings.ts`

Dependencies: none.
`tools.lock.json` pins verification tools: node 26.5. Licence: `Apache-2.0` (`LICENCE`, `NOTICE`).

## Provided interfaces
- `interfaces/calendar.json` defines `calendar` (com.clodhub/calendar) version 1.1.0.

## Required interfaces
- `records` (com.clodhub/records) version 1.0.0, supplied by the recipe or application (optional; may stay unconnected).

## Integration
Server only. The application creates the calendar once per process with `createCalendar({ records })`, passing the store it opened for the records slot (the calendar keeps its access token, so one per process means one token request an hour), and gives it to reservations with the Google calendar ids to book into and to check. Every operation fails open: without the two environment variables, with a refused token, or when Google cannot be reached, `busy` and `createEvent` give null and `deleteEvent` false, each logged, and reservations goes ahead. A calendar Google answers with an error for counts as free (logged). Requests time out after 10 seconds. The copies are written after Google answers and never read for busy times; a deleted event, or one Google no longer has, loses its copy. Arguments outside their shape throw `RangeError`.

## Visual definition and connected examples
`visual/definition.json` maps its ports to the provided and required interfaces. `visual/examples/connected.json` connects the component to an illustrative application consumer. Both image formats and a text description are retained under `visual/output/`.

## Infrastructure
A Google account with the shop's calendars, and a Google Cloud project with the Google Calendar API enabled and a service account with a JSON key; each calendar is shared with the service account's address with permission to make changes to events. The Calendar API's Standard Tier has no charge and allows 10,000 requests a minute per project and 600 a minute per user per project; the service account is the one user (https://developers.google.com/workspace/calendar/api/guides/quotas, read on 2026-11-26). Each availability check is one free/busy request, each booking one insert and each cancellation one delete, plus at most one token request an hour per server process. The copies need the records store's space, about half a kilobyte an event.

## Verification
`tests/web.test.ts` generates an RSA key pair with WebCrypto, verifies the JWT of the token request with the public key, and drives the token endpoint, free/busy, insert and delete through a `fetch` double that acts as Google: the key with and without `\n` escapes, the token kept until a minute before it expires, dropped when Google refuses it and shared by callers at the same moment, the request addresses, headers and bodies, Google's offsets turned into UTC blocks cut to the range, calendar errors counted as free, the source's colour and time zone, deletes of unknown and removed events, refused tokens (asked again next time), network errors, refused and unreadable replies and a timeout, missing and broken keys (nothing sent), the copies in the records store with their removal, a store that fails, the copies moved with an export, simulated mode, argument errors and the example. The calendar class's own suite (`classes/calendar-class/check.mjs`) checks the shared contract in simulated mode.

- `node --test tests/web.test.ts` (web, required-local; tools: node 26.5)

## Scenarios and presentation
A shop that already plans its days in Google Calendar takes online bookings into its room calendar; a service booked by phone and entered in Google by hand blocks that time online too. Home visits book into a second calendar for travel. The owner later moves to records-calendar without an outside account, and the copies come along as its events.

## Updates and removal
Patch updates replace the files only; the copies follow `interfaces/calendar-event.schema.json`, which every version reads. Removing the component leaves the events in Google Calendar and the copies in the records store, where records-calendar takes them over when its calendar names are the same Google calendar ids.
