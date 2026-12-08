import { shouldFireReminder } from "../src/jobs/reminder-schedule";
import { formatEcuadorTime, ecuadorDayRangeUtc, ecuadorDateParts } from "../src/shared/ecuador-time";

const rec = (type: string, date: string, hhmm: string, frequency: number | null) => ({
  type,
  start_date: new Date(`${date}T00:00:00Z`),
  time: new Date(`1970-01-01T${hhmm}:00Z`),
  frequency,
});
const firing = (r: any, fromIso: string, hours: number) => {
  const out: string[] = [];
  const from = Date.parse(fromIso);
  for (let m = 0; m < hours * 60; m++) {
    const t = from + m * 60000;
    if (shouldFireReminder(r, t)) out.push(new Date(t).toLocaleString("sv", { timeZone: "America/Guayaquil" }));
  }
  return out;
};

console.log("offset proceso (min):", new Date().getTimezoneOffset());
console.log("med 08:00 c/8h:", firing(rec("medicamento", "2026-12-07", "08:00", 8), "2026-12-07T00:00:00-05:00", 36));
console.log("med 10:00 c/5h:", firing(rec("medicamento", "2026-12-07", "10:00", 5), "2026-12-07T00:00:00-05:00", 48));
console.log("med futura (inicia 8 dic 08:00), ventana 7 dic:", firing(rec("medicamento", "2026-12-08", "08:00", 8), "2026-12-07T00:00:00-05:00", 24));
console.log("cita 7 dic 01:00 2h antes:", firing(rec("cita", "2026-12-07", "01:00", 2), "2026-12-06T00:00:00-05:00", 72));
console.log("cita 10:00 0h:", firing(rec("cita", "2026-12-07", "10:00", 0), "2026-12-07T00:00:00-05:00", 24));
console.log("hora 17:00Z ->", formatEcuadorTime(new Date("2026-12-07T17:00:00Z")), JSON.stringify(ecuadorDateParts(new Date("2026-12-07T04:30:00Z"))));
const r = ecuadorDayRangeUtc(1);
console.log("rango +1:", r.start.toISOString(), r.end.toISOString());
