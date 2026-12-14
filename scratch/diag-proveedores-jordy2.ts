// Solo lectura: todos los proveedores no-medico con su categoria.
import * as dotenv from "dotenv"; dotenv.config();
import { getPrismaClient } from "../src/shared/prisma";
(async () => {
  const prisma = getPrismaClient();
  const ps = await prisma.providers.findMany({ select: { commercial_name: true, verification_status: true, category_id: true } });
  const cats = await prisma.service_categories.findMany({ select: { id: true, slug: true } });
  const cm = new Map(cats.map(c => [c.id, c.slug]));
  for (const p of ps) if (cm.get(p.category_id!) !== "doctor") console.log(cm.get(p.category_id!), "|", p.commercial_name, "|", p.verification_status);
  console.log("total proveedores:", ps.length);
  await prisma.$disconnect();
})();
