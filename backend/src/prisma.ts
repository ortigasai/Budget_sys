import { PrismaClient } from "@prisma/client";

// User.passwordHash is left out of every query result by default, including
// users reached through relations (`createdBy: true`,
// `include: { decidedBy: true }`, ...), so a route that returns a whole user
// record can't leak it. Code that really needs the hash (only password login
// in routes/auth.ts) asks for it explicitly per query, with
// `select: { passwordHash: true }` (or `omit: { passwordHash: false }`). Writes (create/update/upsert with
// `data: { passwordHash }`) are unaffected. The Express JSON replacer in
// lib/jsonSafety.ts is a second, independent guard on the way out.
export const prisma = new PrismaClient({
  omit: { user: { passwordHash: true } },
});
