import { getPrismaClient } from "./prisma";

/**
 * Anuncio a TODOS los pacientes de un proveedor nuevo ("¡Nuevo especialista
 * disponible!", etc.).
 *
 * Antes se enviaba en el mismo instante en que el admin aprobaba la
 * solicitud, cuando el proveedor todavía no había configurado nada: el
 * paciente tocaba la notificación y veía una ficha sin horarios (y en médicos
 * y estética, sin turnos para reservar).
 *
 * Ahora:
 *  - Ambulancia: se anuncia al aprobar (no maneja horarios).
 *  - Resto: se anuncia cuando el proveedor pasa de "sin horarios" a "con
 *    horarios" (o farmacia marcada 24h). Si al aprobar ya los tiene, se
 *    anuncia al aprobar.
 *
 * No hay columna "ya anunciado" (se evitó una migración). La protección contra
 * duplicados es doble: el disparo solo ocurre en la transición sin → con
 * horarios, y además se revisa si ya existen notificaciones "new_provider"
 * de ese proveedor.
 */

const ANNOUNCE_AT_APPROVAL = new Set(["ambulance"]);

// Evita dos anuncios simultáneos del mismo proveedor (dos guardados seguidos).
const inFlight = new Set<string>();

/** true si el proveedor ya tiene lo mínimo para mostrarse al paciente. */
export async function isProviderReadyToAnnounce(providerId: string): Promise<boolean> {
  const prisma = getPrismaClient();
  const branches = await prisma.provider_branches.findMany({
    where: { provider_id: providerId },
    select: { is_24h: true, _count: { select: { provider_schedules: true } } },
  });
  return branches.some((b: any) => b.is_24h === true || b._count.provider_schedules > 0);
}

async function alreadyAnnounced(providerId: string): Promise<boolean> {
  const prisma = getPrismaClient();
  const rows: Array<{ n: number }> = await prisma.$queryRawUnsafe(
    `SELECT count(*)::int AS n FROM notifications
      WHERE data->>'event' = 'new_provider' AND data->>'providerId' = $1`,
    providerId,
  );
  return (rows?.[0]?.n ?? 0) > 0;
}

/** Arma y envía el anuncio masivo. No valida condiciones: usar las funciones de abajo. */
async function sendNewProviderBroadcast(providerId: string): Promise<void> {
  const prisma = getPrismaClient();
  const provider = await prisma.providers.findUnique({
    where: { id: providerId },
    include: {
      users: { include: { clinics: true } },
      service_categories: true,
      provider_specialties: { include: { specialties: true } },
      pharmacy_chains: true,
      provider_branches: { include: { cities: true } },
    },
  });
  if (!provider) return;

  const { patientNotificationService } = await import("./patient-notification.service");
  const { softCapitalizeName, joinWithAnd } = await import("./display-name");

  const categorySlug = provider.service_categories?.slug;
  const mainBranch =
    provider.provider_branches?.find((b: any) => b.is_main) ||
    provider.provider_branches?.[0];
  const chainName = provider.pharmacy_chains?.name;

  // El paciente debe ver el nombre del establecimiento, no el del
  // representante legal. Las farmacias de cadena se registran sin nombre
  // propio, así que su nombre es el de la cadena.
  const providerName = softCapitalizeName(
    (categorySlug === "pharmacy" ? chainName : undefined) ||
      provider.commercial_name ||
      mainBranch?.name ||
      "Un nuevo proveedor",
  );

  let type: any = "sistema";
  let title = "¡Nuevo proveedor disponible! 🎉";
  let body = `${providerName} se ha unido a DOCALINK. Ya puedes consultar sus servicios y agendar con ellos.`;

  if (categorySlug === "doctor") {
    type = "cita";
    const specialtiesList = provider.provider_specialties?.map((ps) => ps.specialties?.name).filter(Boolean) || [];
    const specialtiesText = specialtiesList.length > 0 ? `, especialista en ${joinWithAnd(specialtiesList as string[])},` : "";
    title = "¡Nuevo especialista disponible! 🩺";
    body = `Dr(a). ${providerName}${specialtiesText} se ha unido a DOCALINK. Ya puedes agendar tu cita.`;
  } else if (categorySlug === "pharmacy") {
    type = "farmacia";
    const chainText = chainName && chainName !== providerName ? ` de la cadena ${chainName}` : "";
    const cityText = mainBranch?.cities?.name ? ` en ${mainBranch.cities.name}` : "";
    title = "¡Nueva farmacia disponible! 💊";
    body = `La farmacia ${providerName}${chainText} abrió un nuevo punto${cityText} en DOCALINK. Ya puedes consultar su ubicación y servicios de entrega.`;
  } else if (categorySlug === "laboratory") {
    type = "laboratorio";
    title = "¡Nuevo laboratorio disponible! 🔬";
    body = `El laboratorio ${providerName} se ha unido a DOCALINK. Ya puedes consultar su catálogo de exámenes y contacto directo.`;
  } else if (categorySlug === "ambulance") {
    type = "ambulancia";
    title = "¡Nuevo servicio de ambulancia! 🚑";
    body = `El servicio de ambulancias ${providerName} se ha unido a DOCALINK para ofrecer atención y traslados de emergencia.`;
  } else if (categorySlug === "supplies") {
    type = "insumo";
    title = "¡Nueva tienda de insumos médicos! 📦";
    body = `${providerName} se ha unido a DOCALINK. Ya puedes consultar su catálogo de productos y equipos médicos.`;
  } else if (categorySlug === "clinic" || categorySlug === "clinica") {
    type = "cita";
    title = "¡Nueva clínica disponible! 🏥";
    body = `La clínica ${providerName} se ha unido a DOCALINK. Ya puedes agendar citas en sus consultorios.`;
  } else if (categorySlug === "aesthetic") {
    type = "cita";
    title = "¡Nuevo centro estético disponible! 💆";
    body = `El centro estético ${providerName} se ha unido a DOCALINK. Ya puedes conocer sus tratamientos y agendar tu cita.`;
  }

  // Destino explícito del tap. Sin esto la app enruta por tipo/palabras
  // clave y una notificación de nuevo servicio termina abriendo "Mis citas".
  // Ojo: el detalle de farmacia se abre con el id de la SUCURSAL y el de
  // clínica con el id de la clínica, no con el del provider.
  let clinicId = (provider.users as any)?.clinics?.id as string | undefined;
  if (!clinicId && provider.users?.id && (categorySlug === "clinic" || categorySlug === "clinica")) {
    const clinic = await prisma.clinics.findUnique({
      where: { user_id: provider.users.id },
      select: { id: true },
    });
    clinicId = clinic?.id;
  }

  let targetScreen: string | undefined;
  let targetId: string | undefined;
  switch (categorySlug) {
    case "doctor":
      targetScreen = "DoctorDetail";
      targetId = provider.id;
      break;
    case "pharmacy":
      targetScreen = "FarmaciaDetail";
      targetId = mainBranch?.id;
      break;
    case "laboratory":
      targetScreen = "LaboratorioDetail";
      targetId = provider.id;
      break;
    case "ambulance":
      targetScreen = "AmbulanciaDetail";
      targetId = provider.id;
      break;
    case "supplies":
      targetScreen = "InsumoDetail";
      targetId = provider.id;
      break;
    case "clinic":
    case "clinica":
      targetScreen = "ClinicaDetail";
      targetId = clinicId;
      break;
    case "aesthetic":
      targetScreen = "EsteticaDetail";
      targetId = provider.id;
      break;
  }

  console.log(`🔔 [NEW_PROVIDER] Enviando anuncio de nuevo proveedor a todos los pacientes: ${providerName}`);
  await patientNotificationService.broadcast({
    type,
    title,
    body,
    data: {
      event: "new_provider",
      providerId: provider.id,
      category: categorySlug,
      ...(mainBranch?.id ? { branchId: mainBranch.id } : {}),
      ...(clinicId ? { clinicId } : {}),
      ...(targetScreen && targetId ? { targetScreen, targetId } : {}),
    },
  });
}

async function announceOnce(providerId: string, origin: string): Promise<void> {
  if (inFlight.has(providerId)) return;
  inFlight.add(providerId);
  try {
    if (await alreadyAnnounced(providerId)) {
      console.log(`ℹ️ [NEW_PROVIDER] ${providerId} ya fue anunciado antes; no se repite (${origin})`);
      return;
    }
    await sendNewProviderBroadcast(providerId);
  } finally {
    inFlight.delete(providerId);
  }
}

/**
 * Llamar al aprobar la solicitud. Anuncia ya si es ambulancia o si el
 * proveedor ya tiene horarios; si no, queda pendiente hasta que los configure.
 */
export async function announceNewProviderOnApproval(providerId: string): Promise<void> {
  try {
    const prisma = getPrismaClient();
    const provider = await prisma.providers.findUnique({
      where: { id: providerId },
      select: { service_categories: { select: { slug: true } } },
    });
    const slug = provider?.service_categories?.slug || "";

    if (ANNOUNCE_AT_APPROVAL.has(slug) || (await isProviderReadyToAnnounce(providerId))) {
      await announceOnce(providerId, "aprobación");
    } else {
      console.log(
        `⏳ [NEW_PROVIDER] ${providerId} (${slug}) aprobado sin horarios: el anuncio a pacientes se enviará cuando los configure`,
      );
    }
  } catch (err: any) {
    console.error("❌ [NEW_PROVIDER] Error en anuncio al aprobar:", err?.message);
  }
}

/**
 * Llamar DESPUÉS de guardar el perfil/horarios. `wasReadyBefore` es el valor
 * de isProviderReadyToAnnounce() leído ANTES de guardar. Solo anuncia si el
 * proveedor está aprobado y acaba de pasar de "sin horarios" a "con horarios".
 * Nunca lanza: un fallo aquí no debe romper el guardado.
 */
export async function announceNewProviderIfBecameReady(
  providerId: string,
  wasReadyBefore: boolean,
): Promise<void> {
  try {
    if (wasReadyBefore) return;
    const prisma = getPrismaClient();
    const provider = await prisma.providers.findUnique({
      where: { id: providerId },
      select: { verification_status: true, service_categories: { select: { slug: true } } },
    });
    if (provider?.verification_status !== "APPROVED") return;
    if (ANNOUNCE_AT_APPROVAL.has(provider.service_categories?.slug || "")) return;
    if (!(await isProviderReadyToAnnounce(providerId))) return;

    await announceOnce(providerId, "primer horario configurado");
  } catch (err: any) {
    console.error("❌ [NEW_PROVIDER] Error en anuncio tras configurar horarios:", err?.message);
  }
}
