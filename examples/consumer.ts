import { createCalendar, type Fetch } from "../implementation/server/index.ts";

// Example Studio checks a day's busy times across its two Google calendars, books a treatment and cancels it.
// Without `fetch` and `env` it calls Google with the server's environment; with `simulate` it calls nothing.
export async function bookAndCancel(options: { fetch?: Fetch; env?: Record<string, string | undefined>; simulate?: boolean } = {}) {
  const calendar = createCalendar(options);
  const rooms = ["room-1@group.calendar.google.com", "home-visits@group.calendar.google.com"];
  const busy = await calendar.busy({ calendars: rooms, from: new Date("2026-06-02T08:00:00Z"), to: new Date("2026-06-02T18:00:00Z") });
  const booking = await calendar.createEvent({
    calendar: rooms[0],
    start: new Date("2026-06-02T10:00:00Z"),
    end: new Date("2026-06-02T11:00:00Z"),
    summary: "Relaxing Massage - Sam P.",
    description: "Client: Sam P.\nEmail: sam@example.com",
    timeZone: "Europe/Madrid",
  });
  const cancelled = booking !== null && (await calendar.deleteEvent({ calendar: booking.calendar, id: booking.id }));
  return { busy, booking, cancelled };
}
