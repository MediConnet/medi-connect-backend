// ESCRITURA (aprobada por el usuario 2026-12-14): crea la cuenta paciente para la revisión de Apple.
import * as dotenv from "dotenv"; dotenv.config();
import { randomUUID } from "crypto";
import * as bcrypt from "bcrypt";
import { getPrismaClient } from "../src/shared/prisma";
const EMAIL = "revision@docalink.com";
const PASSWORD = process.argv[2];
(async () => {
  const prisma = getPrismaClient();
  const existing = await prisma.users.findFirst({ where: { email: { equals: EMAIL, mode: "insensitive" } } });
  if (existing) { console.log("YA EXISTE", existing.id, existing.role); await prisma.$disconnect(); return; }
  const hash = await bcrypt.hash(PASSWORD, 10);
  const r = await prisma.$transaction(async (tx) => {
    const u = await tx.users.create({ data: { id: randomUUID(), email: EMAIL, password_hash: hash, role: "patient", is_active: true } });
    await tx.patients.create({ data: { id: randomUUID(), user_id: u.id, full_name: "Revisión Apple", phone: null } });
    return u;
  });
  const check = await prisma.users.findUnique({ where: { id: r.id }, select: { password_hash: true, role: true, is_active: true } });
  console.log("CREADA", r.id, check?.role, check?.is_active, "login ok:", await bcrypt.compare(PASSWORD, check!.password_hash));
  await prisma.$disconnect();
})();
