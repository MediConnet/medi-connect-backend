import { ReminderType } from "../shared/enums";
import { patientNotificationService } from "../shared/patient-notification.service";
import { getPrismaClient } from "../shared/prisma";
import { pushNotificationService } from "../shared/push-notification.service";
import { getRemindersFromCache, triggerCacheReload } from "./reminder-cache";
import { formatEcuadorTime } from "../shared/ecuador-time";
import { reminderStartMs, shouldFireReminder } from "./reminder-schedule";

export { shouldFireReminder };

export async function checkReminders() {
  const prisma = getPrismaClient();

  const nowMinuteMs = Math.floor(Date.now() / 60000) * 60000;
  const nowLabel = formatEcuadorTime(new Date(nowMinuteMs));

  console.log(`\n⏰ [CRON] Iniciando (Hora Ecuador: ${nowLabel})`);

  try {
    const cachedReminders = getRemindersFromCache();

    const potentialReminders = cachedReminders.filter((record) =>
      shouldFireReminder(record, nowMinuteMs),
    );

    if (potentialReminders.length === 0) {
      console.log("ℹ️ [CRON] Sin recordatorios para este minuto.");
      return;
    }

    console.log(
      `📊 [CRON] Procesando ${potentialReminders.length} candidatos...`,
    );

    let sentCount = 0;
    let needsCacheReload = false;

    for (const record of potentialReminders) {
      const { patient_id, title, note, push_token, id, type, frequency } =
        record;

      const startMs = reminderStartMs(record);
      const appointmentLabel = formatEcuadorTime(new Date(startMs));

      console.log(`   🔎 ID ${id} | Hora Recordatorio: ${appointmentLabel} vs Hora Actual: ${nowLabel}`);

      let notifTitle = "";
      let notifBody = note ? `${title}\n${note}` : title;

      if (type === ReminderType.MEDICAMENTO) {
        notifTitle = `💊 Hora de tu medicamento (${nowLabel})`;
      } else {
        const hoursBefore = frequency || 0;
        notifTitle = `📅 Recordatorio: ${title}`;
        notifBody = `Es a las ${appointmentLabel}${hoursBefore > 0 ? ` (en ${hoursBefore} h)` : ""}${note ? `\n${note}` : ""}`;
      }

      // === ENVIAR ===
      {
        const notificationType =
          type === ReminderType.MEDICAMENTO ? "farmacia" : "cita";

        // 1. Crear Notificación Interna para el historial del App
        await patientNotificationService.create({
          patientId: patient_id,
          type: notificationType,
          title: notifTitle,
          body: notifBody,
          data: { 
            targetScreen: "Reminders", 
            reminderId: id,
            type: "recordatorio" 
          },
        });

        // 2. Enviar Push Notification (Firebase/Expo)
        if (push_token) {
          try {
            if (push_token.startsWith("ExponentPushToken") || push_token.startsWith("ExpoPushToken")) {
              await pushNotificationService.send(
                [push_token],
                notifTitle,
                notifBody,
                { 
                  type: "recordatorio", // Identificador clave para que el app active la alarma visual/vibratoria
                  targetScreen: "Reminders", 
                  reminderId: id 
                }
              );
              console.log(
                `      📲 Push enviado a ${push_token.substring(0, 15)}...`,
              );
            } else {
              console.log(`      ⚠️ Token inválido: ${push_token}`);
            }
          } catch (pushError) {
            console.error("      ❌ Error enviando push:", pushError);
          }
        }

        // Si es una cita o general, desactivar tras el primer aviso (a menos que se quiera recurrencia, que no es el caso aquí)
        if (type === ReminderType.CITA || type === ReminderType.GENERAL) {
          await prisma.patient_reminders.update({
            where: { id },
            data: { is_active: false },
          });
          console.log("      🔄 Recordatorio de cita completado y desactivado.");
          needsCacheReload = true;
        }

        sentCount++;
      }
    }

    if (needsCacheReload) {
      await triggerCacheReload();
    }

    if (sentCount > 0) {
      console.log(`✅ [CRON] Éxito: ${sentCount} notificaciones enviadas.`);
    }
  } catch (error) {
    console.error("❌ [CRON] Error crítico:", error);
  }
}
