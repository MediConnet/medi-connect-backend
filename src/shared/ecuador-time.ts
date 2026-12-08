export const ECUADOR_TZ = "America/Guayaquil";

export function formatEcuadorDateLong(date: Date): string {
  return date.toLocaleDateString("es-EC", {
    timeZone: ECUADOR_TZ,
    weekday: "long",
    day: "numeric",
    month: "long",
  });
}

export function formatEcuadorTime(date: Date): string {
  return new Intl.DateTimeFormat("en-GB", {
    timeZone: ECUADOR_TZ,
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
  }).format(date);
}

const MESES_ES = [
  "enero", "febrero", "marzo", "abril", "mayo", "junio",
  "julio", "agosto", "septiembre", "octubre", "noviembre", "diciembre",
];

/** "7 de diciembre de 2026 a las 14:05", en hora de Ecuador. */
export function formatEcuadorDateTimeText(date: Date): string {
  const { y, m, d, hh, mm } = ecuadorDateParts(date);
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${d} de ${MESES_ES[m - 1]} de ${y} a las ${pad(hh)}:${pad(mm)}`;
}

export function ecuadorDateParts(date: Date): { y: number; m: number; d: number; hh: number; mm: number } {
  const parts = new Intl.DateTimeFormat("en-GB", {
    timeZone: ECUADOR_TZ,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
  }).formatToParts(date);
  const get = (type: string) => Number(parts.find((p) => p.type === type)?.value);
  return {
    y: get("year"),
    m: get("month"),
    d: get("day"),
    hh: get("hour") % 24,
    mm: get("minute"),
  };
}

export function ecuadorDayRangeUtc(offsetDays: number): { start: Date; end: Date } {
  const { y, m, d } = ecuadorDateParts(new Date());
  const base = new Date(Date.UTC(y, m - 1, d + offsetDays));
  const iso = base.toISOString().slice(0, 10);
  const start = new Date(`${iso}T00:00:00-05:00`);
  const end = new Date(start.getTime() + 24 * 60 * 60 * 1000 - 1);
  return { start, end };
}
