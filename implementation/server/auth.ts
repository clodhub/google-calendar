// A service account's access token: a JWT signed RS256 with WebCrypto, exchanged at Google's token endpoint and kept until
// a minute before it expires.

export const TOKEN_URL = "https://oauth2.googleapis.com/token";
export const CALENDAR_SCOPE = "https://www.googleapis.com/auth/calendar";
export const REQUEST_TIMEOUT_MS = 10_000;
const LIFETIME_SECONDS = 3600;
const RENEW_BEFORE_SECONDS = 60;

export type Fetch = (input: string, init?: RequestInit) => Promise<Response>;
export type Log = (message: string, error?: unknown) => void;

export function base64url(bytes: Uint8Array): string {
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

// The key bytes of a PEM private key as a service account's key file holds it (PKCS #8); a literal \n is a line break.
export function pemBody(pem: string): Uint8Array<ArrayBuffer> {
  const match = /-----BEGIN ([A-Z ]+)-----([\s\S]*?)-----END \1-----/.exec(pem.replace(/\\n/g, "\n"));
  if (!match) throw new RangeError("the private key is not PEM text");
  if (match[1] !== "PRIVATE KEY") throw new RangeError(`the PEM text holds ${match[1]}, not the PKCS #8 PRIVATE KEY of a service account key file`);
  return Uint8Array.from(atob(match[2].replace(/\s+/g, "")), (character) => character.charCodeAt(0));
}

export async function importPrivateKey(pem: string): Promise<CryptoKey> {
  return crypto.subtle.importKey("pkcs8", pemBody(pem), { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" }, false, ["sign"]);
}

export async function signedAssertion(key: CryptoKey, claims: Record<string, unknown>): Promise<string> {
  const encoder = new TextEncoder();
  const signed = `${base64url(encoder.encode(JSON.stringify({ alg: "RS256", typ: "JWT" })))}.${base64url(encoder.encode(JSON.stringify(claims)))}`;
  return `${signed}.${base64url(new Uint8Array(await crypto.subtle.sign("RSASSA-PKCS1-v1_5", key, encoder.encode(signed))))}`;
}

// The body of a response as JSON, or null when it is empty or not JSON; reading it releases the connection.
export async function jsonOf(response: Response): Promise<unknown> {
  try {
    const text = await response.text();
    return text === "" ? null : JSON.parse(text);
  } catch {
    return null;
  }
}

// forget() drops the kept token, for when Google refuses it before it expires.
export type TokenSource = { token(): Promise<string | null>; forget(): void };

export function createTokenSource(options: { clientEmail: string; privateKey: string; fetch: Fetch; now: () => Date; log: Log }): TokenSource {
  let key: Promise<CryptoKey> | null = null;
  let kept: { token: string; renewAt: number } | null = null;
  let pending: Promise<string | null> | null = null;

  async function request(): Promise<string | null> {
    try {
      key ??= importPrivateKey(options.privateKey);
      const issued = Math.floor(options.now().getTime() / 1000);
      const assertion = await signedAssertion(await key,
        { iss: options.clientEmail, scope: CALENDAR_SCOPE, aud: TOKEN_URL, iat: issued, exp: issued + LIFETIME_SECONDS });
      const response = await options.fetch(TOKEN_URL, {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({ grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer", assertion }).toString(),
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      });
      const body = (await jsonOf(response)) as { access_token?: unknown; expires_in?: unknown; error?: unknown; error_description?: unknown } | null;
      if (!response.ok || typeof body?.access_token !== "string" || body.access_token === "") {
        const reason = [body?.error, body?.error_description].filter((part) => typeof part === "string").join(": ");
        options.log(`the access token was refused (HTTP ${response.status}${reason ? `, ${reason}` : ""})`);
        return null;
      }
      const seconds = typeof body.expires_in === "number" && body.expires_in > 0 ? body.expires_in : LIFETIME_SECONDS;
      kept = { token: body.access_token, renewAt: (issued + seconds - RENEW_BEFORE_SECONDS) * 1000 };
      return kept.token;
    } catch (error) {
      options.log("no access token", error);
      return null;
    }
  }

  return {
    async token() {
      if (kept !== null && options.now().getTime() < kept.renewAt) return kept.token;
      pending ??= request().finally(() => {
        pending = null;
      });
      return pending;
    },
    forget() {
      kept = null;
    },
  };
}
