export function describeAppointmentWith(params: {
  providerName: string;
  isAesthetic?: boolean;
  clinicName?: string | null;
}): string {
  const provider = params.providerName.trim();
  if (params.isAesthetic) return `en ${provider}`;
  const clinic = params.clinicName?.trim();
  const base = `con Dr(a). ${provider}`;
  if (!clinic || clinic.toLowerCase() === provider.toLowerCase()) return base;
  return `${base} en ${clinic}`;
}
