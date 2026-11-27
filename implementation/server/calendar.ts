import { createTokenSource, jsonOf, REQUEST_TIMEOUT_MS, type Fetch, type TokenSource } from "./auth.ts";
import { rawSettings } from "./settings.ts";

export type BusyBlock = { start: string; end: string };
export type BusyQuery = { calendars: readonly string[]; from: Date; to: Date };
export type NewEvent = { calendar: string; start: Date; end: Date; summary: string; description: string; timeZone: string };
export type CreatedEvent = { id: string; link: string | null; calendar: string };
export type EventReference = { calendar: string; id: string };
// The copy of an event kept in the shop's records store (calendar-event.schema.json): Google's event id and calendar id.
export type EventCopy = {
  _id: string; calendar: string; start: Date; end: Date; summary: string; description: string; timeZone: string; createdAt: Date; provider: "google";
};

// The calendar class's client.
export interface Calendar {
  readonly kind: string;
  busy(query: BusyQuery): Promise<BusyBlock[] | null>;
  createEvent(event: NewEvent): Promise<CreatedEvent | null>;
  deleteEvent(event: EventReference): Promise<boolean>;
  ics?(calendar: string, from: Date, to: Date): Promise<string | null>;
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

function instant(value: unknown, name: string): Date {
  if (!(value instanceof Date) || Number.isNaN(value.getTime())) throw new RangeError(`${name} is a valid Date`);
  return new Date(value.getTime());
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

// The calendars of a busy query that have names, without repeats; null when it lists calendars and none has a name.
function calendarNames(list: unknown[]): string[] | null {
  const names = list.filter(named);
  if (names.length < list.length) warn("a calendar in the busy query has no name; it is left out");
  if (list.length > 0 && names.length === 0) {
    failed("no calendar in the busy query has a name");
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
  const host = globalThis as unknown as Record<symbol, Map<string, Map<string, NewEvent>> | undefined>;
  const registry = (host[REGISTRY] ??= new Map());
  const kept = registry.get(name) ?? new Map<string, NewEvent>();
  registry.set(name, kept);
  return {
    async busy(calendars, from, to) {
      return busyBlocks([...kept.values()].filter((event) => calendars.includes(event.calendar)), from, to);
    },
    async insert(event) {
      const id = crypto.randomUUID().replace(/-/g, "");
      kept.set(id, structuredClone(event));
      return { id, link: null, calendar: event.calendar };
    },
    async remove(calendar, id) {
      return kept.get(id)?.calendar === calendar && kept.delete(id) ? "deleted" : "missing";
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
      const found = (answer.body as { calendars?: Record<string, { busy?: unknown; errors?: unknown }> } | null)?.calendars ?? {};
      const events: Array<{ start: Date; end: Date }> = [];
      for (const id of calendars) {
        const entry = found[id];
        if (Array.isArray(entry?.errors) && entry.errors.length > 0) {
          const reasons = entry.errors.map((item) => (item as { reason?: unknown })?.reason).filter((reason) => typeof reason === "string");
          warn(`calendar ${id} answered with ${reasons.join(", ") || "an error"}; it counts as free`);
        }
        for (const item of Array.isArray(entry?.busy) ? entry.busy : []) {
          const start = new Date((item as { start?: unknown })?.start as string);
          const end = new Date((item as { end?: unknown })?.end as string);
          if (!Number.isNaN(start.getTime()) && !Number.isNaN(end.getTime())) events.push({ start, end });
        }
      }
      return busyBlocks(events, from, to);
    },

    async insert(event) {
      const answer = await send("POST", `${path("calendars", event.calendar)}/events`, {
        summary: event.summary,
        description: event.description,
        start: { dateTime: event.start.toISOString(), timeZone: event.timeZone },
        end: { dateTime: event.end.toISOString(), timeZone: event.timeZone },
        ...(options.colour === "none" ? {} : { colorId: options.colour.slice(1) }),
      });
      if (answer === null) return null;
      const created = answer.body as { id?: unknown; htmlLink?: unknown } | null;
      if (!answer.response.ok || typeof created?.id !== "string" || created.id === "") {
        failed(`the event was not created on ${event.calendar} (HTTP ${answer.response.status}${errorText(answer.body)})`);
        return null;
      }
      return { id: created.id, link: typeof created.htmlLink === "string" ? created.htmlLink : null, calendar: event.calendar };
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
  deleteOne(filter: Record<string, unknown>): Promise<unknown>;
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

  return {
    kind: "google",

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
      if (!named(fields.calendar)) {
        failed("the event names no calendar; it is not created");
        return null;
      }
      const wanted: NewEvent = { calendar: fields.calendar, start, end, summary: fields.summary, description: fields.description, timeZone };
      const created = await operations.insert(wanted);
      if (created !== null && records !== null) {
        try {
          await copies().insertOne({ _id: created.id, ...wanted, createdAt: new Date(now().getTime()), provider: "google" });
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
      const outcome = await operations.remove(fields.calendar, fields.id);
      if (outcome !== "failed" && records !== null) {
        try {
          await copies().deleteOne({ _id: fields.id, calendar: fields.calendar });
        } catch (error) {
          failed(`the copy of event ${fields.id} was not removed`, error);
        }
      }
      return outcome === "deleted";
    },
  };
}
