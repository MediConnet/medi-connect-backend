// Solo lectura: compara la hora escrita en recordatorios de cita enviados con la hora real de la cita.
import * as dotenv from "dotenv"; dotenv.config();
import { getPrismaClient } from "../src/shared/prisma";
(async () => {
  const prisma = getPrismaClient();
  const notifs = await prisma.notifications.findMany({
    where: { title: { in: ["Recordatorio de Cita (48h)", "Recordatorio de Cita (24h)", "Tu cita es en 2 horas"] } },
    orderBy: { created_at: "desc" }, take: 8,
    select: { title: true, body: true, data: true, created_at: true },
  });
  for (const n of notifs) {
    const apptId = (n.data as any)?.appointmentId;
    const a = apptId ? await prisma.appointments.findUnique({ where: { id: apptId }, select: { scheduled_for: true } }) : null;
    const ec = a?.scheduled_for ? new Intl.DateTimeFormat("es-EC", { timeZone: "America/Guayaquil", dateStyle: "full", timeStyle: "short" }).format(a.scheduled_for) : "?";
    const horaTexto = (n.body || "").match(/(\d{1,2}:\d{2})/)?.[1];
    console.log(`${n.title} | texto dice: ${horaTexto} | cita real (Ecuador): ${ec}`);
  }
  await prisma.$disconnect();
})();
