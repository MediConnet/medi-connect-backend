/**
 * Deja el catalogo listo para produccion:
 *
 *   1. Borra la categoria "Clinica" duplicada (slug `clinic`). El canonico es
 *      `clinica`: es el que produce TYPE_TO_SLUG y el que usa el panel web.
 *      Con las dos filas presentes, el registro resolvia la categoria con un
 *      findFirst sin orden y podia asignar cualquiera de las dos.
 *
 *   2. Inserta las ciudades que falten. El registro de cualquier proveedor
 *      obliga a elegir una ciudad de esta lista, asi que una ciudad ausente
 *      significa que nadie de ahi puede registrarse.
 *
 * Uso:
 *   npx ts-node scripts/seed-catalog.ts            # simulacion
 *   npx ts-node scripts/seed-catalog.ts --apply    # ejecucion real
 *
 * Es idempotente: se puede volver a correr sin duplicar nada.
 */
import * as dotenv from "dotenv";
dotenv.config();

import { randomUUID } from "crypto";
import { getPrismaClient } from "../src/shared/prisma";

const APLICAR = process.argv.includes("--apply");

/** Capitales de provincia (24) + cantones grandes. country siempre "Ecuador". */
const CIUDADES: Array<{ name: string; state: string }> = [
  // ── capitales de provincia ──
  { name: "Cuenca", state: "Azuay" },
  { name: "Guaranda", state: "Bolívar" },
  { name: "Azogues", state: "Cañar" },
  { name: "Tulcán", state: "Carchi" },
  { name: "Riobamba", state: "Chimborazo" },
  { name: "Latacunga", state: "Cotopaxi" },
  { name: "Machala", state: "El Oro" },
  { name: "Esmeraldas", state: "Esmeraldas" },
  { name: "Puerto Baquerizo Moreno", state: "Galápagos" },
  { name: "Guayaquil", state: "Guayas" },
  { name: "Ibarra", state: "Imbabura" },
  { name: "Loja", state: "Loja" },
  { name: "Babahoyo", state: "Los Ríos" },
  { name: "Portoviejo", state: "Manabí" },
  { name: "Macas", state: "Morona Santiago" },
  { name: "Tena", state: "Napo" },
  { name: "Puerto Francisco de Orellana", state: "Orellana" },
  { name: "Puyo", state: "Pastaza" },
  { name: "Quito", state: "Pichincha" },
  { name: "Santa Elena", state: "Santa Elena" },
  { name: "Santo Domingo", state: "Santo Domingo de los Tsáchilas" },
  { name: "Nueva Loja", state: "Sucumbíos" },
  { name: "Ambato", state: "Tungurahua" },
  { name: "Zamora", state: "Zamora Chinchipe" },

  // ── cantones grandes que no son capital de provincia ──
  { name: "Manta", state: "Manabí" },
  { name: "Chone", state: "Manabí" },
  { name: "Durán", state: "Guayas" },
  { name: "Milagro", state: "Guayas" },
  { name: "Daule", state: "Guayas" },
  { name: "Samborondón", state: "Guayas" },
  { name: "Playas", state: "Guayas" },
  { name: "Quevedo", state: "Los Ríos" },
  { name: "Otavalo", state: "Imbabura" },
  { name: "Cayambe", state: "Pichincha" },
  { name: "Sangolquí", state: "Pichincha" },
  { name: "Salinas", state: "Santa Elena" },
  { name: "La Libertad", state: "Santa Elena" },
  { name: "Santa Rosa", state: "El Oro" },
  { name: "Pasaje", state: "El Oro" },
  { name: "Huaquillas", state: "El Oro" },
  { name: "Baños de Agua Santa", state: "Tungurahua" },
];

async function main() {
  const prisma: any = getPrismaClient();

  console.log(
    APLICAR
      ? "=== EJECUCION REAL ===\n"
      : "=== SIMULACION — no se escribe nada (agrega --apply) ===\n",
  );

  // ─────────────────────────────── 1. categoria duplicada
  console.log("1) CATEGORIA \"Clinica\" DUPLICADA");
  const duplicada = await prisma.service_categories.findFirst({
    where: { slug: "clinic" },
    select: { id: true, name: true },
  });
  const canonica = await prisma.service_categories.findFirst({
    where: { slug: "clinica" },
    select: { id: true },
  });

  if (!duplicada) {
    console.log("   no hay fila con slug `clinic`: nada que hacer");
  } else if (!canonica) {
    console.log("   ATENCION: existe `clinic` pero no `clinica`. No se toca nada:");
    console.log("   borrarla dejaria el sistema sin categoria de clinica.");
  } else {
    const enUso = await prisma.providers.count({ where: { category_id: duplicada.id } });
    console.log(`   fila duplicada: id=${duplicada.id} slug=clinic`);
    console.log(`   fila canonica:  id=${canonica.id} slug=clinica`);
    console.log(`   proveedores apuntando a la duplicada: ${enUso}`);

    if (APLICAR) {
      if (enUso > 0) {
        // Se mueven antes de borrar: la FK es NoAction, no cascada.
        const movidos = await prisma.providers.updateMany({
          where: { category_id: duplicada.id },
          data: { category_id: canonica.id },
        });
        console.log(`   ${movidos.count} proveedores movidos a la fila canonica`);
      }
      await prisma.service_categories.delete({ where: { id: duplicada.id } });
      console.log("   fila duplicada borrada");
    } else {
      if (enUso > 0) console.log("   se moverian a la canonica y luego se borraria la duplicada");
      else console.log("   se borraria la duplicada");
    }
  }

  // ─────────────────────────────── 2. ciudades
  console.log("\n2) CIUDADES");
  const existentes = await prisma.cities.findMany({ select: { name: true } });
  const yaEstan = new Set(
    existentes.map((c: any) => String(c.name).trim().toLowerCase()),
  );

  const faltan = CIUDADES.filter((c) => !yaEstan.has(c.name.trim().toLowerCase()));

  console.log(`   en la base: ${existentes.length}`);
  console.log(`   en la lista: ${CIUDADES.length}`);
  console.log(`   faltan: ${faltan.length}`);

  if (faltan.length > 0) {
    for (const c of faltan) {
      console.log(`      ${APLICAR ? "+" : "·"} ${c.name.padEnd(30)} ${c.state}`);
    }
    if (APLICAR) {
      // createMany con skipDuplicates por si otra ejecucion corre a la vez:
      // `name` es unique, asi que una carrera no rompe nada.
      const r = await prisma.cities.createMany({
        data: faltan.map((c) => ({
          id: randomUUID(),
          name: c.name,
          state: c.state,
          country: "Ecuador",
        })),
        skipDuplicates: true,
      });
      console.log(`   insertadas: ${r.count}`);
    }
  }

  // Ciudades en la base que no estan en la lista: no se tocan, solo se avisan.
  const enLista = new Set(CIUDADES.map((c) => c.name.trim().toLowerCase()));
  const sobrantes = existentes
    .map((c: any) => String(c.name))
    .filter((n: string) => !enLista.has(n.trim().toLowerCase()));
  if (sobrantes.length > 0) {
    console.log(`   fuera de la lista (se conservan): ${sobrantes.join(", ")}`);
  }

  // ─────────────────────────────── verificacion
  console.log("\n=== ESTADO FINAL DEL CATALOGO ===");
  for (const t of ["service_categories", "cities", "specialties", "admin_settings", "pharmacy_chains"]) {
    console.log(`   ${t.padEnd(22)} ${await prisma[t].count()} filas`);
  }
  const cats = await prisma.service_categories.findMany({
    select: { id: true, name: true, slug: true, allows_booking: true },
    orderBy: { id: "asc" },
  });
  console.log("   categorias:");
  for (const c of cats) {
    console.log(`      ${String(c.id).padStart(2)} ${String(c.slug).padEnd(12)} ${String(c.name).padEnd(16)} reservable=${c.allows_booking}`);
  }

  if (!APLICAR) {
    console.log("\nPara ejecutarlo de verdad, repite el comando agregando --apply");
  }
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
