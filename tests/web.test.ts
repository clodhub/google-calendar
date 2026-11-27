import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync } from "node:fs";
import {
  API, CALENDAR_SCOPE, createCalendar, DEFAULT_SETTINGS, EVENTS_COLLECTION, installedSettings, settingsFrom, TOKEN_URL, type Fetch,
} from "../implementation/server/index.ts";
import { base64url, createTokenSource, pemBody } from "../implementation/server/auth.ts";
import { busyBlocks } from "../implementation/server/calendar.ts";
import { createStore } from "./fixtures/records.ts";
import { importRendered, placeholders } from "./render.ts";
import { bookAndCancel } from "../examples/consumer.ts";

const template = new URL("../implementation/server/settings.ts", import.meta.url);
const LABEL = "PRIVATE KEY";
const ROOM = "room-1@group.calendar.google.com";
const HOME = "home-visits@group.calendar.google.com";
const EMAIL = "bookings@example-studio.iam.gserviceaccount.com";

// A service account key made here: the private key as PEM text, as a key file holds it, and the public key Google would hold.
const pair = await crypto.subtle.generateKey(
  { name: "RSASSA-PKCS1-v1_5", modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: "SHA-256" }, true, ["sign", "verify"]);
const pkcs8 = Buffer.from(await crypto.subtle.exportKey("pkcs8", pair.privateKey)).toString("base64").match(/.{1,64}/g)!.join("\n");
const pem = `-----BEGIN ${LABEL}-----\n${pkcs8}\n-----END ${LABEL}-----\n`;
// As a .env file or a hosting provider's settings page holds it: line breaks written as \n.
const escapedPem = pem.replace(/\n/g, "\\n");
const env = { GOOGLE_SERVICE_ACCOUNT_EMAIL: EMAIL, GOOGLE_PRIVATE_KEY: escapedPem };

const at = (time: string, day = "05") => new Date(`2026-05-${day}T${time}:00.000Z`);
const block = (start: string, end: string) => ({ start: at(start).toISOString(), end: at(end).toISOString() });
const day = { from: at("00:00"), to: at("00:00", "06") };
const event = (fields: Record<string, unknown> = {}) => ({
  calendar: ROOM, start: at("09:00"), end: at("10:00"), summary: "Relaxing Massage - Sam P.", description: "Client: Sam P.",
  timeZone: "Europe/Madrid", ...fields,
}) as never;
const json = (value: unknown, status = 200) => new Response(JSON.stringify(value), { status, headers: { "content-type": "application/json" } });

async function captured<T>(action: () => Promise<T>): Promise<{ value: T; logged: string[] }> {
  const saved = { warn: console.warn, error: console.error };
  const logged: string[] = [];
  console.warn = console.error = (...parts: unknown[]) => logged.push(parts.map((part) => (part instanceof Error ? part.message : String(part))).join(" "));
  try {
    return { value: await action(), logged };
  } finally {
    Object.assign(console, saved);
  }
}

async function verified(assertion: string): Promise<Record<string, unknown>> {
  assert.match(assertion, /^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/);
  const [header, claims, signature] = assertion.split(".");
  const signedPart = new TextEncoder().encode(`${header}.${claims}`);
  assert.ok(await crypto.subtle.verify("RSASSA-PKCS1-v1_5", pair.publicKey, Buffer.from(signature, "base64url"), signedPart), "signature");
  assert.deepEqual(JSON.parse(Buffer.from(header, "base64url").toString()), { alg: "RS256", typ: "JWT" });
  return JSON.parse(Buffer.from(claims, "base64url").toString());
}

type Call = { url: string; method: string; headers: Record<string, string>; body: string | undefined; signal: unknown };
type Kind = "token" | "freeBusy" | "insert" | "delete";

// Google's token endpoint and Calendar API as far as this component uses them, with replies that a test may replace once.
function fakeGoogle(clock: () => number) {
  const calls: Call[] = [];
  const events = new Map<string, { calendar: string; start: string; end: string }>();
  const tokens = new Map<string, number>();
  const replace: Partial<Record<Kind, Array<(call: Call) => Response | Promise<Response>>>> = {};
  let issued = 0;
  let made = 0;
  const kindOf = (call: Call): Kind => call.url === TOKEN_URL ? "token" : call.url === `${API}/freeBusy` ? "freeBusy" : call.method === "DELETE" ? "delete" : "insert";

  const fetch: Fetch = async (url, init = {}) => {
    const call = { url, method: init.method ?? "GET", headers: Object.fromEntries(new Headers(init.headers).entries()),
      body: typeof init.body === "string" ? init.body : undefined, signal: init.signal };
    calls.push(call);
    const kind = kindOf(call);
    const replacement = replace[kind]?.shift();
    if (replacement) return replacement(call);
    if (kind === "token") {
      const form = new URLSearchParams(call.body);
      assert.equal(call.headers["content-type"], "application/x-www-form-urlencoded");
      assert.equal(form.get("grant_type"), "urn:ietf:params:oauth:grant-type:jwt-bearer");
      const claims = await verified(form.get("assertion")!);
      assert.equal(claims.iss, EMAIL);
      const token = `token-${++issued}`;
      tokens.set(token, clock() + 3600_000);
      return json({ access_token: token, expires_in: 3600, token_type: "Bearer" });
    }
    const token = call.headers.authorization?.replace(/^Bearer /, "") ?? "";
    if (!tokens.has(token) || tokens.get(token)! <= clock()) return json({ error: { code: 401, message: "Invalid Credentials" } }, 401);
    if (kind === "freeBusy") {
      const query = JSON.parse(call.body!);
      const calendars: Record<string, unknown> = {};
      for (const { id } of query.items) {
        calendars[id] = { busy: [...events.values()].filter((item) => item.calendar === id && item.start < query.timeMax && item.end > query.timeMin)
          .map(({ start, end }) => ({ start, end })) };
      }
      return json({ kind: "calendar#freeBusy", timeMin: query.timeMin, timeMax: query.timeMax, calendars });
    }
    const [, calendar, id] = /\/calendars\/([^/]+)\/events(?:\/([^/]+))?$/.exec(url)!.map((part) => part && decodeURIComponent(part));
    if (kind === "insert") {
      const body = JSON.parse(call.body!);
      const eventId = `ev${(++made).toString(32)}abcdef`;
      events.set(eventId, { calendar, start: body.start.dateTime, end: body.end.dateTime });
      return json({ kind: "calendar#event", id: eventId, htmlLink: `https://www.google.com/calendar/event?eid=${eventId}`, ...body });
    }
    if (events.get(id)?.calendar !== calendar) return json({ error: { code: 404, message: "Not Found" } }, 404);
    events.delete(id);
    return new Response(null, { status: 204 });
  };
  const kinds = () => calls.map(kindOf);
  return { fetch, calls, events, tokens, replace, kinds };
}

function setup(options: { records?: { collection(name: string): unknown }; settings?: Record<string, string>; env?: Record<string, string> } = {}) {
  let clock = Date.parse("2026-05-01T08:00:00.000Z");
  const google = fakeGoogle(() => clock);
  const calendar = createCalendar({ env: options.env ?? env, fetch: google.fetch, now: () => new Date(clock), records: options.records, settings: options.settings });
  return { google, calendar, advance: (seconds: number) => { clock += seconds * 1000; }, now: () => new Date(clock) };
}

test("the settings template names only declared plain settings and renders to the defaults", async () => {
  assert.deepEqual(placeholders(template), ["clientEmailVariable", "privateKeyVariable", "colour", "collection"]);
  // The defaults declared in authoring/spec.json collect.
  const rendered = await importRendered<{ rawSettings: Record<string, string> }>(template,
    { clientEmailVariable: "GOOGLE_SERVICE_ACCOUNT_EMAIL", privateKeyVariable: "GOOGLE_PRIVATE_KEY", colour: "c9", collection: "calendarEvents" });
  assert.deepEqual(settingsFrom(rendered.rawSettings), DEFAULT_SETTINGS);
  assert.deepEqual(installedSettings(), DEFAULT_SETTINGS);
  assert.equal(DEFAULT_SETTINGS.collection, EVENTS_COLLECTION);
  assert.deepEqual(settingsFrom({ colour: "none", collection: "studio_events", privateKeyVariable: "STUDIO_KEY" }),
    { ...DEFAULT_SETTINGS, colour: "none", collection: "studio_events", privateKeyVariable: "STUDIO_KEY" });
  for (const raw of [{ clientEmailVariable: "google_email" }, { privateKeyVariable: "" }, { colour: "c12" }, { colour: "c0" }, { colour: "blue" },
    { collection: "calendar-events" }]) {
    assert.throws(() => settingsFrom(raw), RangeError, JSON.stringify(raw));
  }
  assert.throws(() => createCalendar({ env, records: { find() {} } as never }), RangeError);
});

test("the service account's JWT is signed RS256 with the key from the environment, \\n escapes or not (OAuth 2.0 for service accounts)", async () => {
  for (const key of [escapedPem, pem]) {
    const assertions: string[] = [];
    const tokens = createTokenSource({
      clientEmail: EMAIL, privateKey: key, now: () => new Date("2026-05-01T08:00:30.900Z"), log: assert.fail,
      fetch: async (_url, init) => {
        assertions.push(new URLSearchParams(init!.body as string).get("assertion")!);
        return json({ access_token: "token-a", expires_in: 3600 });
      },
    });
    assert.equal(await tokens.token(), "token-a");
    const issued = Date.parse("2026-05-01T08:00:30Z") / 1000;
    assert.deepEqual(await verified(assertions[0]), { iss: EMAIL, scope: CALENDAR_SCOPE, aud: TOKEN_URL, iat: issued, exp: issued + 3600 });
  }
  assert.equal(CALENDAR_SCOPE, "https://www.googleapis.com/auth/calendar");
  assert.equal(base64url(new Uint8Array([251, 255, 191])), "-_-_");
  assert.equal(base64url(new Uint8Array([1])), "AQ");
  assert.throws(() => pemBody("not a key"), RangeError);
  assert.throws(() => pemBody(`-----BEGIN RSA ${LABEL}-----\nAAAA\n-----END RSA ${LABEL}-----`), RangeError);
});

test("the access token is kept until a minute before it expires or Google refuses it, and callers at the same moment share one request", async () => {
  const { google, calendar, advance, now } = setup();
  const tokenRequests = () => google.calls.filter((call) => call.url === TOKEN_URL).length;
  const [first, second] = await Promise.all([calendar.busy({ calendars: [ROOM], ...day }), calendar.busy({ calendars: [ROOM], ...day })]);
  assert.deepEqual([first, second], [[], []]);
  assert.deepEqual(google.kinds(), ["token", "freeBusy", "freeBusy"]);
  advance(3539);
  await calendar.busy({ calendars: [ROOM], ...day });
  assert.equal(google.kinds().filter((kind) => kind === "token").length, 1);
  advance(1);
  await calendar.busy({ calendars: [ROOM], ...day });
  assert.deepEqual(google.kinds().slice(-2), ["token", "freeBusy"]);
  assert.equal(google.calls.at(-1)!.headers.authorization, "Bearer token-2");
  // A shorter lifetime is renewed a minute before its end.
  google.replace.token = [() => {
    google.tokens.set("short", now().getTime() + 120_000);
    return json({ access_token: "short", expires_in: 120 });
  }];
  advance(3600);
  assert.deepEqual(await calendar.busy({ calendars: [ROOM], ...day }), []);
  advance(59);
  assert.deepEqual(await calendar.busy({ calendars: [ROOM], ...day }), []);
  assert.equal(google.calls.at(-1)!.headers.authorization, "Bearer short");
  assert.equal(tokenRequests(), 3);
  advance(1);
  await calendar.busy({ calendars: [ROOM], ...day });
  assert.equal(tokenRequests(), 4);
  // A token Google refuses (401) is dropped, so the next call signs in again.
  google.tokens.clear();
  const refused = await captured(() => calendar.busy({ calendars: [ROOM], ...day }));
  assert.equal(refused.value, null);
  assert.ok(refused.logged[0].includes("401"));
  assert.deepEqual(await calendar.busy({ calendars: [ROOM], ...day }), []);
  assert.equal(tokenRequests(), 5);
});

test("busy asks freeBusy for the calendars and range, and returns Google's blocks cut to it in time order", async () => {
  const { google, calendar } = setup();
  await calendar.createEvent(event({ start: at("15:00"), end: at("16:00") }));
  await calendar.createEvent(event({ calendar: HOME, start: at("08:00"), end: at("09:30") }));
  await calendar.createEvent(event({ start: at("23:00", "04"), end: at("01:00") }));
  assert.deepEqual(await calendar.busy({ calendars: [ROOM, HOME, ROOM], ...day }), [block("00:00", "01:00"), block("08:00", "09:30"), block("15:00", "16:00")]);
  const query = google.calls.at(-1)!;
  assert.equal(query.url, "https://www.googleapis.com/calendar/v3/freeBusy");
  assert.equal(query.method, "POST");
  assert.equal(query.headers["content-type"], "application/json");
  assert.ok(query.signal instanceof AbortSignal);
  assert.deepEqual(JSON.parse(query.body!), { timeMin: day.from.toISOString(), timeMax: day.to.toISOString(), items: [{ id: ROOM }, { id: HOME }] });
  // Google writes times in the requested zone's offset; blocks come back as UTC instants.
  google.replace.freeBusy = [() => json({ calendars: { [ROOM]: { busy: [{ start: "2026-05-05T11:00:00+02:00", end: "2026-05-05T12:30:00+02:00" },
    { start: "not a time", end: "2026-05-05T12:30:00+02:00" }] } } })];
  assert.deepEqual(await calendar.busy({ calendars: [ROOM], ...day }), [block("09:00", "10:30")]);
  assert.deepEqual(await calendar.busy({ calendars: [], ...day }), []);
  assert.equal(google.calls.at(-1)!.url, `${API}/freeBusy`);
  assert.deepEqual(busyBlocks([{ start: at("06:00"), end: at("07:00") }], at("07:00"), at("08:00")), []);
});

test("a calendar Google answers with an error counts as free and the error is logged", async () => {
  const { google, calendar } = setup();
  google.replace.freeBusy = [() => json({ calendars: { [ROOM]: { busy: [{ start: at("09:00").toISOString(), end: at("10:00").toISOString() }] },
    [HOME]: { errors: [{ domain: "global", reason: "notFound" }], busy: [] } } })];
  const result = await captured(() => calendar.busy({ calendars: [ROOM, HOME], ...day }));
  assert.deepEqual(result.value, [block("09:00", "10:00")]);
  assert.equal(result.logged.length, 1);
  assert.ok(result.logged[0].includes("notFound"));
});

test("createEvent inserts the event with the source's colour and time zone and returns its id and link", async () => {
  const { google, calendar } = setup();
  const created = await calendar.createEvent(event({ description: "Client: Sam P.\nPhone: +44 20 7946 0000", timeZone: "europe/madrid" }));
  const insert = google.calls.at(-1)!;
  assert.equal(insert.url, "https://www.googleapis.com/calendar/v3/calendars/room-1%40group.calendar.google.com/events");
  assert.equal(insert.method, "POST");
  assert.equal(insert.headers.authorization, "Bearer token-1");
  assert.deepEqual(JSON.parse(insert.body!), {
    summary: "Relaxing Massage - Sam P.", description: "Client: Sam P.\nPhone: +44 20 7946 0000",
    start: { dateTime: "2026-05-05T09:00:00.000Z", timeZone: "Europe/Madrid" }, end: { dateTime: "2026-05-05T10:00:00.000Z", timeZone: "Europe/Madrid" },
    colorId: "9",
  });
  assert.deepEqual(created, { id: "ev1abcdef", link: "https://www.google.com/calendar/event?eid=ev1abcdef", calendar: ROOM });
  for (const [colour, expected] of [["none", undefined], ["c11", "11"]]) {
    const { google: other, calendar: coloured } = setup({ settings: { colour: colour! } });
    await coloured.createEvent(event());
    assert.equal(JSON.parse(other.calls.at(-1)!.body!).colorId, expected);
  }
  google.replace.insert = [() => json({ id: "ev2abcdef" })];
  assert.deepEqual(await calendar.createEvent(event()), { id: "ev2abcdef", link: null, calendar: ROOM });
});

test("deleteEvent removes the event from its calendar; another calendar's or an unknown event is false", async () => {
  const { google, calendar } = setup();
  const created = await calendar.createEvent(event());
  assert.equal((await captured(() => calendar.deleteEvent({ calendar: HOME, id: created!.id }))).value, false);
  assert.equal(await calendar.deleteEvent({ calendar: ROOM, id: created!.id }), true);
  const removal = google.calls.at(-1)!;
  assert.equal(removal.method, "DELETE");
  assert.equal(removal.url, `${API}/calendars/room-1%40group.calendar.google.com/events/${created!.id}`);
  assert.equal(removal.body, undefined);
  const again = await captured(() => calendar.deleteEvent({ calendar: ROOM, id: created!.id }));
  assert.equal(again.value, false);
  assert.ok(again.logged[0].includes("404"));
  google.replace.delete = [() => json({ error: { code: 410, message: "Resource has been deleted" } }, 410)];
  assert.equal((await captured(() => calendar.deleteEvent({ calendar: ROOM, id: "gone12345" }))).value, false);
  assert.deepEqual(await calendar.busy({ calendars: [ROOM], ...day }), []);
});

test("failures are logged and fail open: busy null, createEvent null, deleteEvent false, and nothing secret in the log", async () => {
  const { google, calendar } = setup();
  const refused = () => json({ error: "invalid_grant", error_description: "Invalid JWT Signature." }, 400);
  google.replace.token = [refused, refused, refused];
  const noToken = [
    await captured(() => calendar.busy({ calendars: [ROOM], ...day })),
    await captured(() => calendar.createEvent(event())),
    await captured(() => calendar.deleteEvent({ calendar: ROOM, id: "ev1abcdef" })),
  ];
  assert.deepEqual(noToken.map((result) => result.value), [null, null, false]);
  for (const result of noToken) {
    assert.equal(result.logged.length, 1);
    assert.ok(result.logged[0].includes("invalid_grant: Invalid JWT Signature."), result.logged[0]);
    assert.equal(result.logged[0].includes(pkcs8.slice(0, 40)), false);
  }
  // A refused token is not kept: the next call asks again.
  assert.deepEqual(await calendar.busy({ calendars: [ROOM], ...day }), []);
  assert.equal(google.calls.filter((call) => call.url === TOKEN_URL).length, 4);
  const failures: Array<[Kind, () => Response | Promise<Response>, () => Promise<unknown>, unknown, string]> = [
    ["freeBusy", () => Promise.reject(new TypeError("fetch failed")), () => calendar.busy({ calendars: [ROOM], ...day }), null, "fetch failed"],
    ["freeBusy", () => json({ error: { code: 403, message: "Rate Limit Exceeded" } }, 403), () => calendar.busy({ calendars: [ROOM], ...day }), null, "Rate Limit Exceeded"],
    ["freeBusy", () => new Response("<html>bad gateway</html>", { status: 502 }), () => calendar.busy({ calendars: [ROOM], ...day }), null, "502"],
    ["insert", () => json({ kind: "calendar#event" }), () => calendar.createEvent(event()), null, "not created"],
    ["insert", () => new Response("not json", { status: 200 }), () => calendar.createEvent(event()), null, "not created"],
    ["insert", () => json({ error: { code: 404, message: "Not Found" } }, 404), () => calendar.createEvent(event()), null, "Not Found"],
    ["delete", () => Promise.reject(new TypeError("fetch failed")), () => calendar.deleteEvent({ calendar: ROOM, id: "ev1abcdef" }), false, "fetch failed"],
    ["delete", () => json({ error: { code: 500, message: "Backend Error" } }, 500), () => calendar.deleteEvent({ calendar: ROOM, id: "ev1abcdef" }), false, "Backend Error"],
  ];
  for (const [kind, reply, operation, expected, text] of failures) {
    google.replace[kind] = [reply];
    const result = await captured(operation);
    assert.equal(result.value, expected, text);
    assert.equal(result.logged.length, 1, text);
    assert.ok(result.logged[0].includes(text), result.logged[0]);
  }
  const timedOut = setup();
  timedOut.google.replace.token = [() => Promise.reject(new DOMException("The operation was aborted due to timeout", "TimeoutError"))];
  assert.equal((await captured(() => timedOut.calendar.busy({ calendars: [ROOM], ...day }))).value, null);
});

test("without a service account in the environment nothing is sent: busy null, createEvent null, deleteEvent false", async () => {
  for (const missing of [{}, { GOOGLE_SERVICE_ACCOUNT_EMAIL: EMAIL }, { GOOGLE_PRIVATE_KEY: escapedPem }, { GOOGLE_SERVICE_ACCOUNT_EMAIL: " ", GOOGLE_PRIVATE_KEY: pem }]) {
    const { google, calendar } = setup({ env: missing });
    const results = [
      await captured(() => calendar.busy({ calendars: [ROOM], ...day })),
      await captured(() => calendar.createEvent(event())),
      await captured(() => calendar.deleteEvent({ calendar: ROOM, id: "ev1abcdef" })),
    ];
    assert.deepEqual(results.map((result) => result.value), [null, null, false]);
    assert.ok(results.every((result) => result.logged[0].includes("not configured: set GOOGLE_SERVICE_ACCOUNT_EMAIL and GOOGLE_PRIVATE_KEY")));
    assert.equal(google.calls.length, 0);
  }
  const named = setup({ env: { STUDIO_EMAIL: EMAIL, STUDIO_KEY: pem }, settings: { clientEmailVariable: "STUDIO_EMAIL", privateKeyVariable: "STUDIO_KEY" } });
  assert.deepEqual(await named.calendar.busy({ calendars: [ROOM], ...day }), []);
  const broken = setup({ env: { ...env, GOOGLE_PRIVATE_KEY: "-----BEGIN KEY-----\\nnot base64!\\n-----END KEY-----" } });
  const result = await captured(() => broken.calendar.busy({ calendars: [ROOM], ...day }));
  assert.equal(result.value, null);
  assert.ok(result.logged[0].includes("no access token"));
  assert.equal(broken.google.calls.length, 0);
});

test("with a records store, a copy of each event is kept in the shape of calendar-event.schema.json and removed with it; busy never reads it", async () => {
  const store = createStore();
  const { google, calendar, now } = setup({ records: store });
  const created = await calendar.createEvent(event());
  const copies = store.collection(EVENTS_COLLECTION);
  assert.deepEqual(await copies.find({}), [{
    _id: created!.id, calendar: ROOM, start: at("09:00"), end: at("10:00"), summary: "Relaxing Massage - Sam P.", description: "Client: Sam P.",
    timeZone: "Europe/Madrid", createdAt: now(), provider: "google",
  }]);
  const schema = JSON.parse(readFileSync(new URL("../interfaces/calendar-event.schema.json", import.meta.url), "utf8"));
  const line = store.exportAll().trim().split("\n").map((text) => JSON.parse(text)).find((item) => item.document);
  for (const key of Object.keys(line.document)) assert.ok(key in schema.properties, key);
  for (const key of schema.required) assert.ok(key in line.document, key);
  assert.deepEqual(schema.properties.provider.enum, ["google"]);
  // busy asks Google only.
  await copies.insertOne({ _id: "local-only", calendar: ROOM, start: at("12:00"), end: at("13:00") });
  assert.deepEqual(await calendar.busy({ calendars: [ROOM], ...day }), [block("09:00", "10:00")]);
  // A failed delete keeps the copy; a delete, or an event Google no longer has, removes it.
  google.replace.delete = [() => json({ error: { code: 500, message: "Backend Error" } }, 500)];
  assert.equal((await captured(() => calendar.deleteEvent({ calendar: ROOM, id: created!.id }))).value, false);
  assert.equal(await copies.countDocuments({ _id: created!.id }), 1);
  assert.equal(await calendar.deleteEvent({ calendar: ROOM, id: created!.id }), true);
  assert.equal(await copies.countDocuments({ _id: created!.id }), 0);
  const second = await calendar.createEvent(event());
  google.events.delete(second!.id);
  assert.equal((await captured(() => calendar.deleteEvent({ calendar: ROOM, id: second!.id }))).value, false);
  assert.equal(await copies.countDocuments({ provider: "google" }), 0);
  // Another collection, by setting.
  const other = setup({ records: store, settings: { collection: "studioEvents" } });
  await other.calendar.createEvent(event());
  assert.equal(await store.collection("studioEvents").countDocuments({ provider: "google" }), 1);
});

test("a copy that cannot be kept is logged and the event is still returned; the copies move with the records store", async () => {
  const failing = { collection: () => ({ insertOne: () => Promise.reject(new Error("store unavailable")), deleteOne: () => Promise.reject(new Error("store unavailable")) }) };
  const { calendar } = setup({ records: failing });
  const created = await captured(() => calendar.createEvent(event()));
  assert.equal(created.value?.calendar, ROOM);
  assert.ok(created.logged[0].includes("copy was not kept"));
  const deleted = await captured(() => calendar.deleteEvent({ calendar: ROOM, id: created.value!.id }));
  assert.equal(deleted.value, true);
  assert.ok(deleted.logged[0].includes("not removed"));
  const source = createStore();
  const kept = await setup({ records: source }).calendar.createEvent(event());
  const destination = createStore();
  assert.deepEqual(destination.importAll(source.exportAll()), { collections: 1, records: 1 });
  assert.equal((await destination.collection(EVENTS_COLLECTION).findOne({ _id: kept!.id }))?.provider, "google");
});

test("simulated mode keeps the events in the process and sends nothing", async () => {
  const store = createStore();
  const settings = { collection: `simulated${Date.now()}` };
  const calendar = createCalendar({ simulate: true, env: {}, records: store, settings, fetch: () => assert.fail("nothing is sent") });
  assert.equal(calendar.kind, "google");
  assert.equal("ics" in calendar, false);
  const created = await calendar.createEvent(event());
  assert.match(created!.id, /^[0-9a-f]{32}$/);
  assert.equal(created!.link, null);
  assert.deepEqual(await createCalendar({ simulate: true, settings }).busy({ calendars: [ROOM], ...day }), [block("09:00", "10:00")]);
  assert.equal(await calendar.deleteEvent({ calendar: HOME, id: created!.id }), false);
  assert.equal(await calendar.deleteEvent({ calendar: ROOM, id: created!.id }), true);
  assert.equal(await store.collection(settings.collection).countDocuments({}), 0);
});

test("arguments outside their shape are RangeErrors and send nothing", async () => {
  const { google, calendar } = setup();
  await assert.rejects(calendar.busy({ calendars: ROOM as never, ...day }), RangeError);
  await assert.rejects(calendar.busy({ calendars: [ROOM], from: day.to, to: day.from }), RangeError);
  await assert.rejects(calendar.createEvent(event({ end: at("09:00") })), RangeError);
  await assert.rejects(calendar.createEvent(event({ timeZone: "Madrid" })), RangeError);
  await assert.rejects(calendar.createEvent(event({ summary: undefined })), RangeError);
  await assert.rejects(calendar.deleteEvent(undefined as never), RangeError);
  const unnamed = await captured(() => calendar.busy({ calendars: [""], ...day }));
  assert.equal(unnamed.value, null);
  assert.equal(google.calls.length, 0);
});

test("the example checks busy times, books and cancels, against Google and simulated", async () => {
  const { google } = setup();
  const live = await bookAndCancel({ fetch: google.fetch, env });
  assert.deepEqual(live.busy, []);
  assert.equal(live.booking?.calendar, "room-1@group.calendar.google.com");
  assert.equal(live.cancelled, true);
  assert.deepEqual(google.kinds(), ["token", "freeBusy", "insert", "delete"]);
  const simulated = await bookAndCancel({ simulate: true });
  assert.equal(simulated.cancelled, true);
});
