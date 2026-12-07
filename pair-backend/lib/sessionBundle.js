/**
 * Session bundle helpers for Alphabolt Pair.
 *
 * The pairing backend keeps a throwaway Baileys auth folder per pairing
 * attempt (the same files `useMultiFileAuthState` writes: creds.json plus
 * one file per signal key). Once WhatsApp confirms the link, this packs
 * that folder into one session string the visitor pastes into their own
 * bot deploy as SESSION_ID.
 *
 * Format: `ALPHABOLT~<base64url of JSON { v: 1, creds, keys }>`
 *   - creds: the parsed contents of creds.json
 *   - keys:  { "<auth-state id>": <parsed file> } for every other .json
 *            file, e.g. "app-state-sync-key-abc123", "pre-key-1", ...
 *            (the ".json" suffix is stripped so the ids match the
 *            AuthState collection keys the bot already uses).
 *
 * Nothing here logs or keeps the bundle — callers must delete the folder
 * right after building it.
 */
import fs from "node:fs/promises";
import path from "node:path";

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
  const b64 = Buffer.from(JSON.stringify(bundle)).toString("base64url");
  return `ALPHABOLT~${b64}`;
}

/** Decode a session string back into its bundle (used by tests). */
export function decodeSessionId(sessionId) {
  if (typeof sessionId !== "string" || !sessionId.startsWith("ALPHABOLT~")) {
    throw new Error("not an ALPHABOLT~ session id");
  }
  const bundle = JSON.parse(
    Buffer.from(sessionId.slice("ALPHABOLT~".length), "base64url").toString("utf8"),
  );
  if (bundle?.v !== 1 || typeof bundle.creds !== "object" || !bundle.creds) {
    throw new Error("bad session bundle");
  }
  return bundle;
}
