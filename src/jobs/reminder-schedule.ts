import { ReminderType } from "../shared/enums";

export interface ReminderScheduleInput {
  type: string;
  start_date: Date | string;
  time: Date | string;
  frequency: number | null;
}

export function reminderStartMs(rec: ReminderScheduleInput): number {
  const date = new Date(rec.start_date).toISOString().split("T")[0];
  const t = new Date(rec.time);
  const hh = String(t.getUTCHours()).padStart(2, "0");
  const mm = String(t.getUTCMinutes()).padStart(2, "0");
  return Date.parse(`${date}T${hh}:${mm}:00-05:00`);
}

export function shouldFireReminder(rec: ReminderScheduleInput, nowMinuteMs: number): boolean {
  const startMs = reminderStartMs(rec);
  if (Number.isNaN(startMs)) return false;

  if (rec.type === ReminderType.MEDICAMENTO) {
    const freqMin = (rec.frequency || 8) * 60;
    return nowMinuteMs >= startMs && ((nowMinuteMs - startMs) / 60000) % freqMin === 0;
  }

  if (rec.type === ReminderType.CITA || rec.type === ReminderType.GENERAL) {
    const targetMs = startMs - (rec.frequency || 0) * 3600000;
    return nowMinuteMs === targetMs;
  }

  return false;
}
