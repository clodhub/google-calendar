import { createCalendar, type Fetch } from "../implementation/server/index.ts";

// Example Shop checks a day's busy times across its two Google calendars, books a service and cancels it.
// Without `fetch` and `env` it calls Google with the server's environment; with `simulate` it calls nothing.
export async function bookAndCancel(options: { fetch?: Fetch; env?: Record<string, string | undefined>; simulate?: boolean } = {}) {
  const calendar = createCalendar(options);
  const rooms = ["room-1@group.calendar.google.com", "home-visits@group.calendar.google.com"];
  const busy = await calendar.busy({ calendars: rooms, from: "2026-06-02T08:00:00.000Z", to: "2026-06-02T18:00:00.000Z" });
  const booking = await calendar.createEvent({
    calendar: rooms[0],
    clientReference: "example-installation/example-booking",
    start: "2026-06-02T10:00:00.000Z",
    end: "2026-06-02T11:00:00.000Z",
    summary: "Example service 1 - Sam P.",
    description: "Client: Sam P.\nEmail: sam@example.com",
    timeZone: "Europe/Madrid",
  });
  const cancelled = booking !== null && (await calendar.deleteEvent({ calendar: booking.calendar, id: booking.id }));
  return { busy, booking, cancelled };
}
