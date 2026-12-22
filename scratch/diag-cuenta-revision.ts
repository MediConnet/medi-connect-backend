// Solo lectura: verifica la cuenta de prueba que usa Apple para revisar.
import * as dotenv from "dotenv"; dotenv.config();
import { getPrismaClient } from "../src/shared/prisma";
(async () => {
  const prisma = getPrismaClient();
  const u = await prisma.users.findFirst({
    where: { email: { equals: "kevincata2005@gmail.com", mode: "insensitive" } },
    select: { id: true, email: true, role: true, is_active: true, created_at: true },
  });
  console.log(u ?? "NO EXISTE");
  await prisma.$disconnect();
})();
