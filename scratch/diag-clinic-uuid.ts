import * as dotenv from "dotenv"; dotenv.config();
import { getPrismaClient } from "../src/shared/prisma";
(async () => {
  const p = getPrismaClient();
  try {
    const r = await p.clinic_doctors.findFirst({ where: { clinic_id: "", user_id: "00000000-0000-0000-0000-000000000000" } });
    console.log("OK, sin error:", r);
  } catch (e: any) { console.log("FALLA:", (e.message || "").split("\n").filter(Boolean).slice(-2).join(" | ")); }
  process.exit(0);
})();
