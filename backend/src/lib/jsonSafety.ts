// Keys that must never appear in an API response, at any depth. Applied to
// every res.json() through Express's "json replacer" setting (see app.ts),
// so a new route that returns a raw Prisma record is still safe even if a
// query opted back into a hidden field.
const NEVER_SERIALISE = new Set(["passwordHash", "password_hash"]);

export function safeJsonReplacer(key: string, value: unknown): unknown {
  return NEVER_SERIALISE.has(key) ? undefined : value;
}
