// Solo lectura: lista las cuentas admin y busca los dos correos de admin.
import * as dotenv from "dotenv"; dotenv.config();
import { getPrismaClient } from "../src/shared/prisma";
(async () => {
  const prisma = getPrismaClient();
  const admins = await prisma.users.findMany({ where: { role: "admin" }, select: { email: true, is_active: true, created_at: true } });
  console.log("ADMINS:", admins);
  const two = await prisma.users.findMany({ where: { email: { in: ["admin@docalink.com", "panel.docalink@hotmail.com"], mode: "insensitive" } }, select: { email: true, role: true, is_active: true } });
  console.log("BUSCADOS:", two);
  await prisma.$disconnect();
})();
