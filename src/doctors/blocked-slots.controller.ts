import { APIGatewayProxyEventV2, APIGatewayProxyResult } from "aws-lambda";
import { AuthContext, requireAuth } from "../shared/auth";
import { getPrismaClient } from "../shared/prisma";
import { errorResponse, successResponse } from "../shared/response";

/**
 * Bloqueos de fecha del médico independiente / centro estético.
 *
 * Se guardan en `blocked_slots` (por sucursal), que es la tabla que consulta
 * la disponibilidad (`availability.controller.ts`) tanto al listar horarios
 * como al validar una reserva. Antes se guardaban en `date_block_requests`
 * sin proveedor: el bloqueo no afectaba a los pacientes y todos los médicos
 * veían (y podían borrar) los bloqueos de todos.
 *
 * Convención de horas: `@db.Time` guarda la hora de Ecuador en los dígitos UTC
 * (igual que provider_schedules), y `date` es `@db.Date` (YYYY-MM-DD).
 */

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const TIME_RE = /^([01]\d|2[0-3]):[0-5]\d$/;

const timeToDb = (hhmm: string) => new Date(`1970-01-01T${hhmm}:00.000Z`);
const timeFromDb = (d: Date) =>
  `${String(d.getUTCHours()).padStart(2, "0")}:${String(d.getUTCMinutes()).padStart(2, "0")}`;
const dateFromDb = (d: Date) => d.toISOString().slice(0, 10);

async function getProviderBranchIds(userId: string) {
  const prisma = getPrismaClient();
  const provider = await prisma.providers.findFirst({
    where: { user_id: userId },
    select: {
      id: true,
      provider_branches: { select: { id: true, is_main: true }, orderBy: { is_main: "desc" } },
    },
  });
  if (!provider) return null;
  return {
    providerId: provider.id,
    branchIds: provider.provider_branches.map((b) => b.id),
    mainBranchId: provider.provider_branches[0]?.id ?? null,
  };
}

const mapSlot = (s: { id: string; branch_id: string; date: Date; start_time: Date; end_time: Date; reason: string | null; created_at: Date }) => ({
  id: s.id,
  branchId: s.branch_id,
  date: dateFromDb(s.date),
  startTime: timeFromDb(s.start_time),
  endTime: timeFromDb(s.end_time),
  reason: s.reason || "",
  createdAt: s.created_at.toISOString(),
});

/**
 * GET /api/doctors/blocked-slots
 * Bloqueos del proveedor autenticado (de hoy en adelante).
 */
export async function getBlockedSlots(event: APIGatewayProxyEventV2): Promise<APIGatewayProxyResult> {
  try {
    const authResult = await requireAuth(event);
    if ("statusCode" in authResult) return authResult;
    const authContext = authResult as AuthContext;
    const prisma = getPrismaClient();

    const ctx = await getProviderBranchIds(authContext.user.id);
    if (!ctx || ctx.branchIds.length === 0) return successResponse([]);

    // "Hoy" en Ecuador (UTC-5) como fecha @db.Date
    const todayEc = new Date(Date.now() - 5 * 3600 * 1000).toISOString().slice(0, 10);

    const slots = await prisma.blocked_slots.findMany({
      where: { branch_id: { in: ctx.branchIds }, date: { gte: new Date(`${todayEc}T00:00:00.000Z`) } },
      orderBy: [{ date: "asc" }, { start_time: "asc" }],
    });

    return successResponse(slots.map(mapSlot));
  } catch (error: any) {
    console.error("Error getting blocked slots:", error);
    return errorResponse("Error al obtener los bloqueos");
  }
}

/**
 * POST /api/doctors/blocked-slots
 * Body: { date: "YYYY-MM-DD", startTime?: "HH:mm", endTime?: "HH:mm", reason?: string }
 * Sin horas = día completo (00:00–23:59).
 */
export async function createBlockedSlot(event: APIGatewayProxyEventV2): Promise<APIGatewayProxyResult> {
  try {
    const authResult = await requireAuth(event);
    if ("statusCode" in authResult) return authResult;
    const authContext = authResult as AuthContext;
    const prisma = getPrismaClient();

    let body: any;
    try {
      body = JSON.parse(event.body || "{}");
    } catch {
      return errorResponse("Datos inválidos", 400);
    }

    const date = String(body.date || "");
    const startTime = String(body.startTime || "00:00");
    const endTime = String(body.endTime || "23:59");
    if (!DATE_RE.test(date) || Number.isNaN(Date.parse(`${date}T00:00:00Z`))) {
      return errorResponse("Fecha inválida. Usa el formato AAAA-MM-DD.", 400);
    }
    if (!TIME_RE.test(startTime) || !TIME_RE.test(endTime) || startTime >= endTime) {
      return errorResponse("Rango de horas inválido.", 400);
    }
    const todayEc = new Date(Date.now() - 5 * 3600 * 1000).toISOString().slice(0, 10);
    if (date < todayEc) {
      return errorResponse("No puedes bloquear una fecha pasada.", 400);
    }

    const ctx = await getProviderBranchIds(authContext.user.id);
    if (!ctx || !ctx.mainBranchId) {
      return errorResponse("No se encontró tu consultorio para registrar el bloqueo.", 404);
    }

    const dbDate = new Date(`${date}T00:00:00.000Z`);
    const existing = await prisma.blocked_slots.findFirst({
      where: {
        branch_id: ctx.mainBranchId,
        date: dbDate,
        start_time: timeToDb(startTime),
        end_time: timeToDb(endTime),
      },
    });
    if (existing) return successResponse(mapSlot(existing));

    const reason = typeof body.reason === "string" ? body.reason.trim().slice(0, 255) : "";
    const created = await prisma.blocked_slots.create({
      data: {
        branch_id: ctx.mainBranchId,
        date: dbDate,
        start_time: timeToDb(startTime),
        end_time: timeToDb(endTime),
        reason: reason || null,
      },
    });

    return successResponse(mapSlot(created), 201);
  } catch (error: any) {
    console.error("Error creating blocked slot:", error);
    return errorResponse("Error al registrar el bloqueo");
  }
}

/**
 * DELETE /api/doctors/blocked-slots/:id
 * Solo puede borrar bloqueos de sus propias sucursales.
 */
export async function deleteBlockedSlot(event: APIGatewayProxyEventV2): Promise<APIGatewayProxyResult> {
  try {
    const authResult = await requireAuth(event);
    if ("statusCode" in authResult) return authResult;
    const authContext = authResult as AuthContext;
    const prisma = getPrismaClient();

    const pathParts = event.requestContext.http.path.split("/");
    const slotId = pathParts[pathParts.length - 1];
    if (!slotId) return errorResponse("ID de bloqueo no proporcionado", 400);

    const ctx = await getProviderBranchIds(authContext.user.id);
    if (!ctx || ctx.branchIds.length === 0) return errorResponse("Bloqueo no encontrado", 404);

    const slot = await prisma.blocked_slots
      .findFirst({ where: { id: slotId, branch_id: { in: ctx.branchIds } } })
      .catch(() => null); // id que no es UUID
    if (!slot) return errorResponse("Bloqueo no encontrado", 404);

    await prisma.blocked_slots.delete({ where: { id: slotId } });
    return successResponse({ id: slotId, deleted: true });
  } catch (error: any) {
    console.error("Error deleting blocked slot:", error);
    return errorResponse("Error al eliminar el bloqueo");
  }
}
