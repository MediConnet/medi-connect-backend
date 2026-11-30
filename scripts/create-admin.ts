/**
 * Crea (o reactiva) una cuenta de administrador.
 *
 * Uso:
 *   # 1. Simulacion: dice que haria, no escribe nada
 *   npx ts-node scripts/create-admin.ts --email=panel.docalink@hotmail.com
 *
 *   # 2. Ejecucion real, con contrasena generada al azar
 *   npx ts-node scripts/create-admin.ts --email=panel.docalink@hotmail.com --apply
 *
 *   # 3. Ejecucion real, con contrasena elegida
 *   npx ts-node scripts/create-admin.ts --email=... --password='TuClave123!' --apply
 *
 * Si el correo ya existe, se le pone el rol admin, se activa y se le asigna la
 * contrasena nueva. Si no existe, se crea.
 *
 * La contrasena generada solo se imprime una vez: guardala en ese momento,
 * porque en la base queda unicamente su hash.
 */
import * as dotenv from "dotenv";
dotenv.config();

import { randomUUID, randomInt } from "crypto";
import * as bcrypt from "bcrypt";
import { getPrismaClient } from "../src/shared/prisma";

function argumento(nombre: string): string | undefined {
  const pref = `--${nombre}=`;
  const encontrado = process.argv.find((a) => a.startsWith(pref));
  return encontrado ? encontrado.slice(pref.length) : undefined;
}

const APLICAR = process.argv.includes("--apply");
const EMAIL = (argumento("email") || "").trim().toLowerCase();
const PASSWORD_DADA = argumento("password") || "";

/**
 * Contrasena al azar con las cuatro familias de caracteres garantizadas.
 * Se usa randomInt (criptografico), no Math.random.
 */
function generarContrasena(): string {
  const minus = "abcdefghijkmnopqrstuvwxyz";   // sin l
  const mayus = "ABCDEFGHJKLMNPQRSTUVWXYZ";    // sin I, O
  const nums = "23456789";                      // sin 0, 1
  const simb = "!@#$%*?-_";
  const todos = minus + mayus + nums + simb;

  const elegir = (set: string) => set[randomInt(set.length)];
  const chars = [elegir(minus), elegir(mayus), elegir(nums), elegir(simb)];
  while (chars.length < 20) chars.push(elegir(todos));

  // Fisher-Yates para que las garantizadas no queden siempre al inicio
  for (let i = chars.length - 1; i > 0; i--) {
    const j = randomInt(i + 1);
    [chars[i], chars[j]] = [chars[j], chars[i]];
  }
  return chars.join("");
}

async function main() {
  const prisma: any = getPrismaClient();

  if (!EMAIL || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(EMAIL)) {
    console.error("Falta --email=<correo valido>");
    process.exit(1);
  }
  if (PASSWORD_DADA && PASSWORD_DADA.length < 8) {
    console.error("La contrasena indicada es demasiado corta (minimo 8).");
    process.exit(1);
  }

  console.log(
    APLICAR
      ? "=== EJECUCION REAL ===\n"
      : "=== SIMULACION — no se escribe nada (agrega --apply) ===\n",
  );

  const existente = await prisma.users.findFirst({
    where: { email: { equals: EMAIL, mode: "insensitive" } },
    select: { id: true, email: true, role: true, is_active: true },
  });

  console.log(`Correo: ${EMAIL}`);
  if (existente) {
    console.log(`   ya existe  ->  rol=${existente.role} activo=${existente.is_active}`);
    console.log("   se le pondra rol admin, se activara y se cambiara su contrasena");
  } else {
    console.log("   no existe  ->  se creara como admin activo");
  }

  if (!APLICAR) {
    console.log("\nPara ejecutarlo de verdad, repite el comando agregando --apply");
    return;
  }

  const password = PASSWORD_DADA || generarContrasena();
  const hash = await bcrypt.hash(password, 10);

  let id: string;
  if (existente) {
    const actualizado = await prisma.users.update({
      where: { id: existente.id },
      data: { password_hash: hash, role: "admin", is_active: true },
    });
    id = actualizado.id;
    console.log("\nactualizado");
  } else {
    const creado = await prisma.users.create({
      data: {
        id: randomUUID(),
        email: EMAIL,
        password_hash: hash,
        role: "admin",
        is_active: true,
      },
    });
    id = creado.id;
    console.log("\ncreado");
  }

  // Cualquier sesion previa de esta cuenta deja de valer: la contrasena cambio.
  const revocadas = await prisma.sessions.updateMany({
    where: { user_id: id, revoked_at: null },
    data: { revoked_at: new Date() },
  });
  if (revocadas.count > 0) {
    console.log(`sesiones anteriores revocadas: ${revocadas.count}`);
  }

  console.log("\n=== CREDENCIALES (se muestran una sola vez) ===");
  console.log(`   correo:     ${EMAIL}`);
  console.log(`   contrasena: ${password}`);
  console.log("   guardalas ahora: en la base solo queda el hash");

  console.log("\n=== ADMINISTRADORES EN LA BASE ===");
  const admins = await prisma.users.findMany({
    where: { role: "admin" },
    select: { email: true, is_active: true, created_at: true },
    orderBy: { email: "asc" },
  });
  for (const a of admins) {
    console.log(`   ${String(a.email).padEnd(34)} activo=${a.is_active}`);
  }
}

main()
  .catch((e) => {
    console.error(e);
    process.exit(1);
  });
