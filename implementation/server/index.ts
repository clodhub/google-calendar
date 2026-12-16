// The entry module of google-calendar's server code: everything code outside the component may use.
export { API, createCalendar, DEFAULT_SETTINGS, EVENTS_COLLECTION, installedSettings, settingsFrom } from "./calendar.ts";
export { CalendarConflictError } from "./recovery.ts";
export type {
  BusyBlock, BusyQuery, Calendar, CalendarOptions, CreatedEvent, EventCopy, EventIdentity, EventReference, GoogleCalendarSettings, NewEvent,
} from "./calendar.ts";
export { CALENDAR_SCOPE, TOKEN_URL } from "./auth.ts";
export type { Fetch } from "./auth.ts";
