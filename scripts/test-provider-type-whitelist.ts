/**
 * Comprueba que el registro solo acepte tipos de proveedor activos.
 *
 * Valida unicamente el esquema (funcion pura): no toca la base de datos.
 *
 *   npx ts-node scripts/test-provider-type-whitelist.ts
 */
import { registerSchema } from "../src/shared/validators";
import { ACTIVE_PROVIDER_TYPES, RETIRED_PROVIDER_TYPES } from "../src/shared/constants";

let pasan = 0;
let fallan = 0;

function comprobar(nombre: string, condicion: boolean, detalle = "") {
  if (condicion) {
    pasan++;
    console.log(`   ok    ${nombre}`);
  } else {
    fallan++;
    console.log(`   FALLA ${nombre}${detalle ? "  -> " + detalle : ""}`);
  }
}

const base = { email: "x@y.com", password: "Clave1234" };

function validar(type?: string) {
  return registerSchema.safeParse(type === undefined ? base : { ...base, type });
}

console.log("TIPOS ACTIVOS (deben pasar):");
for (const tipo of ACTIVE_PROVIDER_TYPES) {
  const r = validar(tipo);
  comprobar(tipo, r.success, r.success ? "" : JSON.stringify(r.error.issues[0]?.message));
}

console.log("\nTIPOS RETIRADOS (deben rechazarse con mensaje de clinicas):");
for (const tipo of RETIRED_PROVIDER_TYPES) {
  const r = validar(tipo);
  const mensaje = r.success ? "" : r.error.issues[0]?.message || "";
  comprobar(
    `${tipo} rechazado`,
    !r.success && mensaje.includes("clínicas"),
    r.success ? "fue aceptado" : mensaje,
  );
}

console.log("\nMAYUSCULAS Y ESPACIOS (no deben servir para colarse):");
for (const tipo of ["Clinica", " CLINICA ", "ClÍnica", "Clinics"]) {
  const r = validar(tipo);
  comprobar(`"${tipo}" rechazado`, !r.success, r.success ? "fue aceptado" : "");
}

console.log("\nTIPOS DESCONOCIDOS (deben rechazarse):");
for (const tipo of ["hospital", "veterinaria", "doctor; drop", "../doctor"]) {
  const r = validar(tipo);
  comprobar(`"${tipo}" rechazado`, !r.success, r.success ? "fue aceptado" : "");
}

console.log("\nSIN TIPO (la app de pacientes no envia el campo):");
comprobar("type ausente pasa", validar().success);
comprobar('type "" pasa', validar("").success);
comprobar('type "   " pasa', validar("   ").success);

console.log("\nCOHERENCIA DE LAS LISTAS:");
comprobar(
  "ninguna lista contiene algo de la otra",
  !ACTIVE_PROVIDER_TYPES.some((t) => RETIRED_PROVIDER_TYPES.includes(t)),
);
comprobar("doctor sigue activo", ACTIVE_PROVIDER_TYPES.includes("doctor"));
comprobar("aesthetic sigue activo", ACTIVE_PROVIDER_TYPES.includes("aesthetic"));
comprobar("lab sigue activo", ACTIVE_PROVIDER_TYPES.includes("lab"));
comprobar("clinica no esta activa", !ACTIVE_PROVIDER_TYPES.includes("clinica"));

console.log(`\n=== ${pasan}/${pasan + fallan} ===`);
process.exit(fallan === 0 ? 0 : 1);
