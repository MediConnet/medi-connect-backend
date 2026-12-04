/** SOLO LECTURA. Reconstruye la linea de tiempo del cobro huerfano. */
import * as dotenv from "dotenv";
dotenv.config();
import { getPrismaClient } from "../src/shared/prisma";

const APPT = "41693309-5c16-4694-ab2d-ee0c03a46e58";
const PAY = "19f86c42-1cd8-47be-a927-c0ab637d8896";

async function main() {
  const prisma: any = getPrismaClient();

  const cita = await prisma.appointments.findUnique({
    where: { id: APPT },
    select: {
      id: true, status: true, is_paid: true, created_at: true,
      updated_at: true, scheduled_for: true, provider_id: true, patient_id: true,
    },
  });
  console.log("=== CITA ===");
  console.log(cita || "(no existe)");

  const pagos = await prisma.payments.findMany({
    where: { appointment_id: APPT },
    select: {
      id: true, status: true, amount_total: true, created_at: true,
      external_transaction_id: true, payment_method: true, paid_at: true,
    },
    orderBy: { created_at: "asc" },
  });
  console.log("\n=== PAGOS DE ESA CITA ===");
  for (const p of pagos) console.log(p);

  console.log("\n=== OTROS PAGOS EN REFUND_REQUESTED ===");
  const huerfanos = await prisma.payments.findMany({
    where: { status: "REFUND_REQUESTED" },
    select: { id: true, appointment_id: true, amount_total: true, created_at: true, external_transaction_id: true },
    orderBy: { created_at: "desc" },
    take: 20,
  });
  console.log(`total: ${huerfanos.length}`);
  for (const p of huerfanos) console.log(p);

  console.log("\n=== REPARTO DE ESTADOS DE PAGO (ultimos 7 dias) ===");
  const desde = new Date(Date.now() - 7 * 24 * 3600 * 1000);
  const porEstado = await prisma.payments.groupBy({
    by: ["status"],
    where: { created_at: { gte: desde } },
    _count: { _all: true },
  });
  for (const r of porEstado) console.log(`   ${String(r.status).padEnd(20)} ${r._count._all}`);
}

main().catch((e) => { console.error(e); process.exit(1); });
