import * as dotenv from "dotenv"; dotenv.config();
import { getPrismaClient } from "../src/shared/prisma";
(async () => {
  const prisma = getPrismaClient();
  const provs = await prisma.providers.findMany({
    where: { verification_status: "APPROVED" },
    select: { id: true, commercial_name: true, service_categories: { select: { slug: true } },
      provider_branches: { select: { id: true, _count: { select: { provider_schedules: true } } } } },
  });
  const rows: Record<string, { total: number; sin: number }> = {};
  for (const p of provs) {
    const slug = p.service_categories?.slug || "?";
    const n = p.provider_branches.reduce((a, b: any) => a + b._count.provider_schedules, 0);
    rows[slug] ??= { total: 0, sin: 0 };
    rows[slug].total++; if (n === 0) rows[slug].sin++;
  }
  console.table(rows);
  process.exit(0);
})();
