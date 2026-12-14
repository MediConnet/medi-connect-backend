// Solo lectura: estado de los proveedores que reporto el tester.
import * as dotenv from "dotenv"; dotenv.config();
import { getPrismaClient } from "../src/shared/prisma";
(async () => {
  const prisma = getPrismaClient();
  for (const t of ["ambu", "equic", "cede", "econom"]) {
    const ps = await prisma.providers.findMany({
      where: { commercial_name: { contains: t, mode: "insensitive" } },
      select: { id: true, commercial_name: true, profile_views: true, service_categories: { select: { slug: true } },
        provider_branches: { select: { id: true, name: true, is_main: true, is_24h: true, coverage_area: true, opening_hours_text: true, rating_cache: true,
          _count: { select: { provider_schedules: true, reviews: true } } } },
        _count: { select: { provider_catalog: true } } },
    });
    for (const p of ps) console.log(JSON.stringify(p));
  }
  const ult = await prisma.reviews.findMany({ orderBy: { created_at: "desc" }, take: 10,
    select: { rating: true, created_at: true, branch_id: true, provider_branches: { select: { name: true, providers: { select: { commercial_name: true } } } } } });
  for (const r of ult) console.log("RESENA", r.created_at?.toISOString(), r.rating, r.branch_id, r.provider_branches?.name, "/", r.provider_branches?.providers?.commercial_name);
  await prisma.$disconnect();
})();
