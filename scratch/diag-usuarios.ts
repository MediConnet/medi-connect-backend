import * as dotenv from "dotenv"; dotenv.config();
import { getPrismaClient } from "../src/shared/prisma";
(async () => {
  const p = getPrismaClient();
  const us = await p.users.findMany({ select: { email: true, role: true, created_at: true }, orderBy: { created_at: "asc" } });
  for (const u of us) console.log(String(u.role).padEnd(9), u.email, u.created_at?.toISOString().slice(0,10));
  process.exit(0);
})();
