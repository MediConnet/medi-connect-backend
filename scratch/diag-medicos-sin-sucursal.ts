// Solo lectura: proveedores aprobados y cuantas sucursales tienen (activas/total).
import * as dotenv from "dotenv"; dotenv.config();
import { getPrismaClient } from "../src/shared/prisma";
(async () => {
  const prisma = getPrismaClient();
  const ps = await prisma.providers.findMany({ select: { commercial_name: true, verification_status: true, category_id: true,
    provider_branches: { select: { is_active: true } } } });
  for (const p of ps) {
    const tot = p.provider_branches.length, act = p.provider_branches.filter(b => b.is_active).length;
    console.log(`${p.commercial_name} | ${p.verification_status} | sucursales activas ${act}/${tot}`);
  }
  await prisma.$disconnect();
})();
