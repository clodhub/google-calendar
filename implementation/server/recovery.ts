import { createHash } from "node:crypto";

export type NewEvent = {
  clientReference: string; calendar: string; start: string; end: string; summary: string; description: string; timeZone: string;
};
export type CreatedEvent = { id: string; link: string | null; calendar: string; status: "active" | "deleted" };
export type EventIdentity = { calendar: string; clientReference: string };

export class CalendarConflictError extends Error {
  readonly code = "CONFLICT";
  constructor() {
    super("The calendar creation reference belongs to a different event");
    this.name = "CalendarConflictError";
  }
}

export function instant(value: unknown, name: string): Date {
  if (typeof value !== "string" || !/^(?!0000)\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/.test(value)) {
    throw new RangeError(`${name} uses YYYY-MM-DDTHH:mm:ss.sssZ in Coordinated Universal Time`);
  }
  const parsed = new Date(value);
  if (!Number.isFinite(parsed.getTime()) || parsed.toISOString() !== value) throw new RangeError(`${name} is not a valid instant`);
  return parsed;
}

export function clientReference(value: unknown): string {
  if (typeof value !== "string" || value.length < 1 || value.length > 200 || /[\u0000-\u001f\u007f\ud800-\udfff]/u.test(value)) {
    throw new RangeError("clientReference is 1 to 200 characters without control characters");
  }
  return value;
}

export const eventId = (event: Pick<NewEvent, "calendar" | "clientReference">) =>
  createHash("sha256").update(JSON.stringify(["clodhub/calendar", event.calendar, event.clientReference])).digest("hex");

export function eventReference(value: EventIdentity): { calendar: string; id: string } {
  if (!value || typeof value !== "object" || typeof value.calendar !== "string" || value.calendar.trim() === "") {
    throw new RangeError("The event reference names a calendar");
  }
  const identity = { calendar: value.calendar, clientReference: clientReference(value.clientReference) };
  return { calendar: identity.calendar, id: eventId(identity) };
}

export const requestHash = (event: NewEvent) => createHash("sha256").update(JSON.stringify([
  event.calendar, event.clientReference, event.start, event.end, event.summary, event.description, event.timeZone,
])).digest("hex");
