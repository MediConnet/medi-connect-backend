// Solo lectura: bloqueos de días guardados por médicos independientes y bloqueos reales.
import * as dotenv from "dotenv"; dotenv.config();
import { getPrismaClient } from "../src/shared/prisma";
(async () => {
  const prisma = getPrismaClient();
  const indep = await prisma.date_block_requests.findMany({ where: { reason: { contains: "[INDEPENDENT]" } }, select: { id: true, date: true, status: true, created_at: true } });
  console.log("date_block_requests [INDEPENDENT]:", indep.length, indep.slice(0, 10));
  console.log("blocked_slots total:", await prisma.blocked_slots.count());
  await prisma.$disconnect();
})();
