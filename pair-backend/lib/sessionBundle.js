/**
 * Session bundle helpers, shared by the Alphabolt Pair backend and the bot.
 *
 * The pairing backend keeps a throwaway Baileys auth folder per pairing
 * attempt (the same files `useMultiFileAuthState` writes: creds.json plus
 * one file per signal key). Once WhatsApp confirms the link, this packs
 * that folder into one session string the visitor pastes into their own
 * bot deploy as SESSION_ID. The bot dashboard uses the same packer to
 * export its live session from MongoDB (buildSessionIdFromDocs).
 * Keep the copies in sync: pair-backend/lib/sessionBundle.js,
 * lyric-video-generator/pair-backend/lib/sessionBundle.js,
 * whatsapp-bot-multidevice/utils/sessionBundle.js.
 *
 * Format: `ALPHABOLT~<base64url of JSON { v: 1, creds, keys }>`
 *   - creds: the parsed contents of creds.json
 *   - keys:  { "<auth-state id>": <parsed file> } for every other .json
 *            file, e.g. "app-state-sync-key-abc123", "pre-key-1", ...
 *            (the ".json" suffix is stripped so the ids match the
 *            AuthState collection keys the bot already uses).
 *
 * Nothing here logs or keeps the bundle. Callers must delete the folder
 * right after building it.
 */
import fs from "node:fs/promises";
import path from "node:path";

/** True for a plain object (not null, not an array). */
function isPlainObject(value) {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * True when a value can round-trip through JSON: only null, finite
 * numbers, strings, booleans, arrays and plain objects, with no cycles
 * and no undefined / function / bigint / symbol values hiding inside.
 */
function isJsonSafe(value, seen = new Set()) {
  if (value === null) return true;
  const type = typeof value;
  if (type === "string" || type === "boolean") return true;
  if (type === "number") return Number.isFinite(value);
  if (type !== "object") return false;
  if (seen.has(value)) return false;
  seen.add(value);
  if (Array.isArray(value)) return value.every((v) => isJsonSafe(v, seen));
  return Object.values(value).every((v) => isJsonSafe(v, seen));
}

/**
 * Validate a session bundle { v: 1, creds, keys }.
 * Returns { ok: true } or { ok: false, error: "<plain-English reason>" }.
 * Never throws and never includes bundle contents in the reason.
 */
export function validateSessionBundle(bundle) {
  if (!isPlainObject(bundle)) {
    return { ok: false, error: "Session bundle is not valid." };
  }
  if (bundle.v !== 1) {
    return { ok: false, error: "Session bundle version is not supported." };
  }
  if (!isPlainObject(bundle.creds)) {
    return { ok: false, error: "Session bundle is missing its login credentials." };
  }
  if (Object.keys(bundle.creds).length === 0) {
    return { ok: false, error: "Session bundle login credentials are empty." };
  }
  if (!isJsonSafe(bundle.creds)) {
    return { ok: false, error: "Session bundle login credentials cannot be saved as JSON." };
  }
  // Sane creds: when Baileys records who the account is, it must look
  // like an account (an object with a text id); when it records whether
  // the number is registered, that must be a true/false value.
  if ("me" in bundle.creds) {
    const me = bundle.creds.me;
    if (!isPlainObject(me) || typeof me.id !== "string" || !me.id) {
      return { ok: false, error: "Session bundle login credentials do not identify an account." };
    }
  }
  if ("registered" in bundle.creds && typeof bundle.creds.registered !== "boolean") {
    return { ok: false, error: "Session bundle login credentials are not valid." };
  }
  if (!isPlainObject(bundle.keys)) {
    return { ok: false, error: "Session bundle is missing its keys." };
  }
  for (const [id, value] of Object.entries(bundle.keys)) {
    if (typeof id !== "string" || !id) {
      return { ok: false, error: "Session bundle has a key with no name." };
    }
    if (!isJsonSafe(value)) {
      return { ok: false, error: "Session bundle contains a key that cannot be saved as JSON." };
    }
  }
  try {
    JSON.stringify(bundle);
  } catch {
    return { ok: false, error: "Session bundle cannot be saved as JSON." };
  }
  return { ok: true };
}

/**
 * True when a string is a well-formed ALPHABOLT~ session id whose bundle
 * passes validateSessionBundle. Never throws.
 */
export function isValidSessionIdString(str) {
  if (typeof str !== "string" || !str.startsWith("ALPHABOLT~")) return false;
  const payload = str.slice("ALPHABOLT~".length);
  if (!payload || !/^[A-Za-z0-9_-]+$/.test(payload)) return false;
  try {
    const bundle = JSON.parse(
      Buffer.from(payload, "base64url").toString("utf8"),
    );
    return validateSessionBundle(bundle).ok;
  } catch {
    return false;
  }
}

export async function buildSessionId(authDir) {
  const files = await fs.readdir(authDir);
  const bundle = { v: 1, creds: null, keys: {} };
  for (const file of files) {
    if (!file.endsWith(".json")) continue;
    const raw = await fs.readFile(path.join(authDir, file), "utf8");
    const data = JSON.parse(raw);
    if (file === "creds.json") bundle.creds = data;
    else bundle.keys[file.replace(/\.json$/, "")] = data;
  }
  if (!bundle.creds) throw new Error("no creds file after linking");
  return encodeSessionBundle(bundle);
}

/** Encode an already-built bundle { v: 1, creds, keys } into an ALPHABOLT~ string. */
export function encodeSessionBundle(bundle) {
  const check = validateSessionBundle(bundle);
  if (!check.ok) throw new Error(check.error);
  const b64 = Buffer.from(JSON.stringify(bundle)).toString("base64url");
  return `ALPHABOLT~${b64}`;
}

/**
 * Build a session string from AuthState documents as stored in MongoDB:
 * docs are { _id, value } where value is the JSON string Baileys wrote.
 * The doc with _id "creds" becomes bundle.creds; every other doc becomes
 * bundle.keys[_id]. Same bundle shape as buildSessionId (folder version),
 * so a string built here imports exactly the same way.
 * Read-only: it never writes, never logs, and skips any record it cannot parse.
 */
export function buildSessionIdFromDocs(docs) {
  const bundle = { v: 1, creds: null, keys: {} };
  for (const doc of docs || []) {
    if (!doc || typeof doc._id !== "string" || typeof doc.value !== "string") continue;
    let data;
    try {
      data = JSON.parse(doc.value);
    } catch {
      continue;
    }
    if (doc._id === "creds") bundle.creds = data;
    else bundle.keys[doc._id] = data;
  }
  return encodeSessionBundle(bundle);
}

/** Decode a session string back into its bundle (used by tests). */
export function decodeSessionId(sessionId) {
  if (typeof sessionId !== "string" || !sessionId.startsWith("ALPHABOLT~")) {
    throw new Error("not an ALPHABOLT~ session id");
  }
  const bundle = JSON.parse(
    Buffer.from(sessionId.slice("ALPHABOLT~".length), "base64url").toString("utf8"),
  );
  const check = validateSessionBundle(bundle);
  if (!check.ok) throw new Error(check.error);
  return bundle;
}
