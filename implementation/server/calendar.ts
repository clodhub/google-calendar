import { createTokenSource, jsonOf, REQUEST_TIMEOUT_MS, type Fetch, type TokenSource } from "./auth.ts";
import { rawSettings } from "./settings.ts";
import { CalendarConflictError, clientReference, eventId, eventReference, instant, requestHash, type NewEvent, type CreatedEvent, type EventIdentity } from "./recovery.ts";
export type { NewEvent, CreatedEvent, EventIdentity } from "./recovery.ts";

export type BusyBlock = { start: string; end: string };
export type BusyQuery = { calendars: readonly string[]; from: string; to: string };
export type EventReference = { calendar: string; id: string };
// The copy of an event kept in the shop's records store (calendar-event.schema.json): Google's event id and calendar id.
export type EventCopy = NewEvent & { _id: string; createdAt: string; deletedAt: string | null; provider: "google" };

// The calendar class's client.
export interface Calendar {
  readonly kind: string;
  eventReference(identity: EventIdentity): EventReference;
  busy(query: BusyQuery): Promise<BusyBlock[] | null>;
  createEvent(event: NewEvent): Promise<CreatedEvent | null>;
  deleteEvent(event: EventReference): Promise<boolean>;
  ics?(calendar: string, from: string, to: string): Promise<string | null>;
}

export type GoogleCalendarSettings = { clientEmailVariable: string; privateKeyVariable: string; colour: string; collection: string };

export const API = "https://www.googleapis.com/calendar/v3";
export const EVENTS_COLLECTION = "calendarEvents";
export const DEFAULT_SETTINGS: GoogleCalendarSettings = {
  clientEmailVariable: "GOOGLE_SERVICE_ACCOUNT_EMAIL", privateKeyVariable: "GOOGLE_PRIVATE_KEY", colour: "c9", collection: EVENTS_COLLECTION,
};

const ENVIRONMENT = /^[A-Z][A-Z0-9_]{0,63}$/;
const IDENTIFIER = /^[A-Za-z][A-Za-z0-9_]{0,63}$/;

// A value still in its {{name}} form (the source, before installation renders it) takes the default.
const unrendered = (value: unknown) => typeof value === "string" && /^\{\{[A-Za-z][A-Za-z0-9_.-]*\}\}$/.test(value);

export function settingsFrom(raw: Partial<Record<keyof GoogleCalendarSettings, unknown>>): GoogleCalendarSettings {
  const value = (name: keyof GoogleCalendarSettings) => (raw[name] === undefined || unrendered(raw[name]) ? DEFAULT_SETTINGS[name] : raw[name]);
  const settings = {
    clientEmailVariable: value("clientEmailVariable"), privateKeyVariable: value("privateKeyVariable"), colour: value("colour"), collection: value("collection"),
  };
  for (const name of ["clientEmailVariable", "privateKeyVariable"] as const) {
    if (typeof settings[name] !== "string" || !ENVIRONMENT.test(settings[name])) {
      throw new RangeError(`${name} is an environment variable name: upper-case letters, digits and underscores`);
    }
  }
  if (typeof settings.colour !== "string" || !/^(none|c([1-9]|1[01]))$/.test(settings.colour)) {
    throw new RangeError("colour is one of Google Calendar's event colours c1 to c11, or none");
  }
  if (typeof settings.collection !== "string" || !IDENTIFIER.test(settings.collection)) {
    throw new RangeError("collection is an identifier: a letter, then letters, digits and underscores");
  }
  return settings as GoogleCalendarSettings;
}

export const installedSettings = (): GoogleCalendarSettings => settingsFrom(rawSettings);

export type CalendarOptions = {
  env?: Record<string, string | undefined>;
  settings?: Partial<GoogleCalendarSettings>;
  fetch?: Fetch;
  records?: { collection(name: string): unknown } | null;
  now?: () => Date;
  simulate?: boolean;
};

// The busy times of the events within the range, cut to it, in time order.
export function busyBlocks(events: ReadonlyArray<{ start: Date; end: Date }>, from: Date, to: Date): BusyBlock[] {
  return events
    .map((event) => [Math.max(event.start.getTime(), from.getTime()), Math.min(event.end.getTime(), to.getTime())] as const)
    .filter(([start, end]) => start < end)
    .sort((a, b) => a[0] - b[0] || a[1] - b[1])
    .map(([start, end]) => ({ start: new Date(start).toISOString(), end: new Date(end).toISOString() }));
}

function fieldsOf(value: unknown, what: string): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) throw new RangeError(`${what} is an object`);
  return value as Record<string, unknown>;
}

function range(from: unknown, to: unknown): { from: Date; to: Date } {
  const range = { from: instant(from, "from"), to: instant(to, "to") };
  if (range.to.getTime() <= range.from.getTime()) throw new RangeError("to is after from");
  return range;
}

function timeZoneOf(value: unknown): string {
  if (typeof value !== "string" || value === "") throw new RangeError("timeZone is an IANA time zone name such as Europe/Madrid");
  try {
    return new Intl.DateTimeFormat("en", { timeZone: value }).resolvedOptions().timeZone;
  } catch {
    throw new RangeError(`timeZone ${JSON.stringify(value)} is not a known time zone`);
  }
}

const named = (value: unknown): value is string => typeof value === "string" && value.trim() !== "";

const warn = (message: string) => console.warn(`google-calendar: ${message}`);
const failed = (message: string, error?: unknown) =>
  error === undefined ? console.error(`google-calendar: ${message}`) : console.error(`google-calendar: ${message}:`, error);

// Invalid calendar names make availability unknown.
function calendarNames(list: unknown[]): string[] | null {
  const names = list.filter(named);
  if (names.length !== list.length) {
    failed("a calendar in the busy query has no name");
    return null;
  }
  return [...new Set(names)];
}

type Operations = {
  busy(calendars: string[], from: Date, to: Date): Promise<BusyBlock[] | null>;
  insert(event: NewEvent): Promise<CreatedEvent | null>;
  remove(calendar: string, id: string): Promise<"deleted" | "missing" | "failed">;
};

const REGISTRY = Symbol.for("clodhub.google-calendar");

// Simulated mode: events in the server process, one set per collection name, shared by every simulated calendar in it.
function simulated(name: string): Operations {
  type Stored = { event: NewEvent | null; calendar: string; deleted: boolean };
  const host = globalThis as unknown as Record<symbol, Map<string, Map<string, Stored>> | undefined>;
  const registry = (host[REGISTRY] ??= new Map());
  const kept = registry.get(name) ?? new Map<string, Stored>();
  registry.set(name, kept);
  return {
    async busy(calendars, from, to) {
      return busyBlocks([...kept.values()].flatMap(({ event, deleted }) =>
        !deleted && event && calendars.includes(event.calendar)
          ? [{ start: new Date(event.start), end: new Date(event.end) }] : []), from, to);
    },
    async insert(event) {
      const id = eventId(event);
      const previous = kept.get(id);
      if (previous?.deleted) return { id, link: null, calendar: event.calendar, status: "deleted" };
      if (previous?.event && requestHash(previous.event) !== requestHash(event)) throw new CalendarConflictError();
      if (!previous) kept.set(id, { event: structuredClone(event), calendar: event.calendar, deleted: false });
      return { id, link: null, calendar: event.calendar, status: previous?.deleted ? "deleted" : "active" };
    },
    async remove(calendar, id) {
      const found = kept.get(id);
      if (!found) {
        kept.set(id, { event: null, calendar, deleted: true });
        return "missing";
      }
      if (found.calendar !== calendar || found.deleted) return "missing";
      found.deleted = true;
      return "deleted";
    },
  };
}

function errorText(body: unknown): string {
  const error = (body as { error?: { message?: unknown } } | null)?.error;
  return typeof error?.message === "string" ? `: ${error.message}` : "";
}

const path = (...parts: string[]) => parts.map(encodeURIComponent).join("/");

// The Google Calendar API: freeBusy.query, events.insert and events.delete with the service account's token.
function live(options: { tokens: TokenSource | null; fetch: Fetch; colour: string; variables: string }): Operations {
  async function send(method: string, resource: string, body?: unknown): Promise<{ response: Response; body: unknown } | null> {
    if (options.tokens === null) {
      failed(`not configured: set ${options.variables}`);
      return null;
    }
    const token = await options.tokens.token();
    if (token === null) return null;
    try {
      const response = await options.fetch(`${API}/${resource}`, {
        method,
        headers: { authorization: `Bearer ${token}`, ...(body === undefined ? {} : { "content-type": "application/json" }) },
        body: body === undefined ? undefined : JSON.stringify(body),
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      });
      if (response.status === 401) options.tokens.forget();
      return { response, body: await jsonOf(response) };
    } catch (error) {
      failed(`${method} ${API}/${resource} failed`, error);
      return null;
    }
  }

  return {
    async busy(calendars, from, to) {
      const answer = await send("POST", "freeBusy", { timeMin: from.toISOString(), timeMax: to.toISOString(), items: calendars.map((id) => ({ id })) });
      if (answer === null) return null;
      if (!answer.response.ok) {
        failed(`free/busy query refused (HTTP ${answer.response.status}${errorText(answer.body)})`);
        return null;
      }
      const found = (answer.body as { calendars?: Record<string, { busy?: unknown; errors?: unknown }> } | null)?.calendars;
      if (!found || typeof found !== "object" || Array.isArray(found)) return null;
      const events: Array<{ start: Date; end: Date }> = [];
      for (const id of calendars) {
        const entry = Object.hasOwn(found, id) ? found[id] : null;
        if (!entry || !Array.isArray(entry.busy)) return null;
        if (entry.errors !== undefined && (!Array.isArray(entry.errors) || entry.errors.length > 0)) {
          failed(`calendar ${id} could not provide its busy times`);
          return null;
        }
        for (const item of Array.isArray(entry?.busy) ? entry.busy : []) {
          const value = item as { start?: unknown; end?: unknown } | null;
          if (typeof value?.start !== "string" || typeof value.end !== "string") return null;
          const start = new Date(value.start);
          const end = new Date(value.end);
          if (!Number.isFinite(start.getTime()) || !Number.isFinite(end.getTime()) || end <= start) return null;
          events.push({ start, end });
        }
      }
      return busyBlocks(events, from, to);
    },

    async insert(event) {
      const id = eventId(event);
      const fingerprint = requestHash(event);
      const answer = await send("POST", `${path("calendars", event.calendar)}/events`, {
        id,
        summary: event.summary,
        description: event.description,
        start: { dateTime: event.start, timeZone: event.timeZone },
        end: { dateTime: event.end, timeZone: event.timeZone },
        extendedProperties: { private: { clodhubRequestHash: fingerprint } },
        ...(options.colour === "none" ? {} : { colorId: options.colour.slice(1) }),
      });
      if (answer === null) return null;
      let resolved = answer;
      if (answer.response.status === 409) {
        const found = await send("GET", path("calendars", event.calendar, "events", id));
        if (found === null) return null;
        if (found.response.status === 410) return { id, link: null, calendar: event.calendar, status: "deleted" };
        resolved = found;
      }
      const created = resolved.body as {
        id?: unknown; htmlLink?: unknown; status?: unknown; extendedProperties?: { private?: { clodhubRequestHash?: unknown } };
      } | null;
      if (!resolved.response.ok || created?.id !== id) {
        failed(`the event could not be resolved on ${event.calendar} (HTTP ${resolved.response.status}${errorText(resolved.body)})`);
        return null;
      }
      if (created.status === "cancelled") return { id, link: null, calendar: event.calendar, status: "deleted" };
      if (created.extendedProperties?.private?.clodhubRequestHash !== fingerprint) throw new CalendarConflictError();
      if (!["confirmed", "tentative"].includes(String(created.status))) return null;
      return { id, link: typeof created.htmlLink === "string" ? created.htmlLink : null, calendar: event.calendar, status: "active" };
    },

    async remove(calendar, id) {
      const answer = await send("DELETE", path("calendars", calendar, "events", id));
      if (answer === null) return "failed";
      if (answer.response.ok) return "deleted";
      if (answer.response.status === 404 || answer.response.status === 410) {
        warn(`event ${id} is not on ${calendar} (HTTP ${answer.response.status})`);
        return "missing";
      }
      failed(`the event ${id} was not deleted from ${calendar} (HTTP ${answer.response.status}${errorText(answer.body)})`);
      return "failed";
    },
  };
}

type CopyCollection = {
  insertOne(doc: EventCopy): Promise<unknown>;
};
type DeletionCollection = {
  insertOne(doc: { _id: string; calendar: string; deletedAt: string }): Promise<unknown>;
  findOne(filter: Record<string, unknown>): Promise<{ _id: string; calendar: string; deletedAt: string | null } | null>;
  updateOne(filter: Record<string, unknown>, update: { $set: { deletedAt: string } }): Promise<unknown>;
};

// Events kept in Google Calendar; with a records store, a copy of each in the shop's own records, never read for busy times.
export function createCalendar(options: CalendarOptions = {}): Calendar {
  const settings = settingsFrom({ ...installedSettings(), ...options.settings });
  const now = options.now ?? (() => new Date());
  const records = options.simulate ? null : options.records ?? null;
  if (records !== null && typeof (records as { collection?: unknown }).collection !== "function") {
    throw new RangeError("records is a records store: an object with collection(name)");
  }
  let operations: Operations;
  if (options.simulate) {
    operations = simulated(settings.collection);
  } else {
    const env = options.env ?? process.env;
    const clientEmail = env[settings.clientEmailVariable];
    const privateKey = env[settings.privateKeyVariable];
    const fetcher = options.fetch ?? ((input: string, init?: RequestInit) => fetch(input, init));
    const tokens = named(clientEmail) && named(privateKey)
      ? createTokenSource({ clientEmail: clientEmail.trim(), privateKey, fetch: fetcher, now, log: failed })
      : null;
    operations = live({ tokens, fetch: fetcher, colour: settings.colour, variables: `${settings.clientEmailVariable} and ${settings.privateKeyVariable}` });
  }
  const copies = () => (records as { collection(name: string): unknown }).collection(settings.collection) as CopyCollection;
  const deletions = () => (records as { collection(name: string): unknown }).collection(settings.collection) as DeletionCollection;
  const hasDeletion = async (reference: EventReference) => {
    if (options.simulate) return false;
    if (records === null) throw new RangeError("Live calendar mutations require shared records for deletion markers");
    const marker = await deletions().findOne({ _id: reference.id, calendar: reference.calendar });
    if (!marker || marker.deletedAt === null) return false;
    instant(marker.deletedAt, "deletedAt");
    return true;
  };
  const retainDeletion = async (reference: EventReference) => {
    if (options.simulate) return;
    if (records === null) throw new RangeError("Live calendar mutations require shared records for deletion markers");
    const deletedAt = now().toISOString();
    try { await deletions().insertOne({ _id: reference.id, calendar: reference.calendar, deletedAt }); }
    catch (error) {
      await deletions().updateOne({ _id: reference.id, calendar: reference.calendar, deletedAt: null }, { $set: { deletedAt } });
      if (!await hasDeletion(reference)) throw error;
    }
  };

  return {
    kind: "google",
    eventReference,

    async busy(query) {
      const fields = fieldsOf(query, "the busy query");
      if (!Array.isArray(fields.calendars)) throw new RangeError("calendars is a list of calendar ids");
      const { from, to } = range(fields.from, fields.to);
      const names = calendarNames(fields.calendars);
      if (names === null) return null;
      if (names.length === 0) return [];
      return operations.busy(names, from, to);
    },

    async createEvent(event) {
      const fields = fieldsOf(event, "the event");
      const { from: start, to: end } = range(fields.start, fields.end);
      if (typeof fields.summary !== "string") throw new RangeError("summary is text");
      if (typeof fields.description !== "string") throw new RangeError("description is text");
      const timeZone = timeZoneOf(fields.timeZone);
      const reference = clientReference(fields.clientReference);
      if (!named(fields.calendar)) {
        failed("the event names no calendar; it is not created");
        return null;
      }
      const wanted: NewEvent = { clientReference: reference, calendar: fields.calendar, start: start.toISOString(),
        end: end.toISOString(), summary: fields.summary, description: fields.description, timeZone };
      const identity = eventReference(wanted);
      try {
        if (await hasDeletion(identity)) return { ...identity, link: null, status: "deleted" };
      } catch (error) { failed("creation could not read deletion markers", error); return null; }
      const created = await operations.insert(wanted);
      if (created !== null) {
        try {
          if (await hasDeletion(identity)) {
            await operations.remove(identity.calendar, identity.id);
            return { ...identity, link: null, status: "deleted" };
          }
        } catch (error) { failed("creation could not resolve deletion markers", error); return null; }
      }
      if (created?.status === "active" && records !== null) {
        try {
          await copies().insertOne({ _id: created.id, ...wanted, createdAt: now().toISOString(), deletedAt: null, provider: "google" });
        } catch (error) {
          failed(`event ${created.id} is in Google Calendar, but its copy was not kept`, error);
        }
      }
      return created;
    },

    async deleteEvent(event) {
      const fields = fieldsOf(event, "the event");
      if (!named(fields.calendar) || !named(fields.id)) {
        failed("the event to delete names no calendar or no id");
        return false;
      }
      try { await retainDeletion({ calendar: fields.calendar, id: fields.id }); }
      catch (error) { failed("deletion intent could not be retained", error); return false; }
      const outcome = await operations.remove(fields.calendar, fields.id);
      return outcome !== "failed";
    },
  };
}
