import * as dotenv from "dotenv"; dotenv.config();
import { getPrismaClient } from "../src/shared/prisma";
(async () => {
  const prisma = getPrismaClient();
  const col: any = await prisma.$queryRawUnsafe(`SELECT data_type FROM information_schema.columns WHERE table_name='notifications' AND column_name='data'`);
  console.log("notifications.data:", col);
  const provs = await prisma.providers.findMany({
    where: { verification_status: "APPROVED" },
    select: { id: true, service_categories: { select: { slug: true } },
      provider_branches: { select: { _count: { select: { provider_schedules: true } } } } },
  });
  for (const p of provs) {
    const r: any = await prisma.$queryRawUnsafe(
      `SELECT count(*)::int AS n FROM notifications WHERE data->>'event'='new_provider' AND data->>'providerId'=$1`, p.id);
    const sch = p.provider_branches.reduce((a, b: any) => a + b._count.provider_schedules, 0);
    console.log(p.service_categories?.slug, p.id.slice(0, 8), "horarios:", sch, "anuncios:", r[0].n);
  }
  process.exit(0);
})();
