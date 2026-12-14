// Solo lectura: una muestra por cada titulo distinto de notificacion enviada.
import * as dotenv from "dotenv"; dotenv.config();
import { getPrismaClient } from "../src/shared/prisma";
(async () => {
  const prisma = getPrismaClient();
  const grupos = await prisma.notifications.groupBy({ by: ["title", "type"], _count: { _all: true }, orderBy: { _count: { title: "desc" } } });
  for (const g of grupos) {
    const m = await prisma.notifications.findFirst({ where: { title: g.title, type: g.type }, orderBy: { created_at: "desc" }, select: { body: true } });
    const body = (m?.body || "").replace(/\s+/g, " ").slice(0, 140);
    console.log(`[${g._count._all}] (${g.type}) ${g.title} || ${body}`);
  }
  await prisma.$disconnect();
})();
