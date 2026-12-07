/** SOLO LECTURA. Valores reales del enum en la base de produccion. */
import * as dotenv from "dotenv";
dotenv.config();
import { getPrismaClient } from "../src/shared/prisma";
async function main() {
  const prisma: any = getPrismaClient();
  const valores = await prisma.$queryRawUnsafe(
    `SELECT e.enumlabel AS valor FROM pg_enum e JOIN pg_type t ON t.oid = e.enumtypid WHERE t.typname = 'enum_notif_types' ORDER BY e.enumsortorder`,
  );
  console.log("enum_notif_types en produccion:", valores.map((v: any) => v.valor).join(", "));
  const porTipo = await prisma.notifications.groupBy({ by: ["type"], _count: { _all: true } });
  console.log("notificaciones guardadas por tipo:");
  for (const r of porTipo) console.log(`   ${String(r.type).padEnd(14)} ${r._count._all}`);
  const anuncios = await prisma.provider_ads.groupBy({ by: ["status"], _count: { _all: true } });
  console.log("anuncios por estado:");
  for (const r of anuncios) console.log(`   ${String(r.status).padEnd(14)} ${r._count._all}`);
}
main().catch((e) => { console.error(e.message); process.exit(1); });
