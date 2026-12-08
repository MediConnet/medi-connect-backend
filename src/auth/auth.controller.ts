import { ECUADOR_TZ } from "../shared/ecuador-time";
import {
  ChangePasswordCommand,
  CognitoIdentityProviderClient,
  InitiateAuthCommand,
  SignUpCommand,
} from "@aws-sdk/client-cognito-identity-provider";
import { APIGatewayProxyEventV2, APIGatewayProxyResult } from "aws-lambda";
import * as bcrypt from "bcrypt";
import * as crypto from "crypto";
import { randomUUID } from "crypto";
import { OAuth2Client } from "google-auth-library";
import { enum_roles, enum_verification } from "../generated/prisma/client";
import { hashToken, issueTokenPair, requireAuth, verifyJWT } from "../shared/auth";
import {
  isProviderApproved,
} from "../clinics/clinic-context";
import {
  CATEGORY_SLUG_ALIASES,
  ROLE_TO_ENUM,
  SLUG_TO_LABEL_ES,
  TYPE_TO_SLUG,
  normalizeProviderServiceType,
} from "../shared/constants";
import { logger } from "../shared/logger";
import {
  isMultipartContentType,
  parseMultipartBody,
} from "../shared/multipart";
import { getPrismaClient } from "../shared/prisma";
import {
  errorResponse,
  internalErrorResponse,
  notFoundResponse,
  successResponse,
  unauthorizedResponse,
} from "../shared/response";
import {
  comprobarIntentosLogin,
  limpiarBloqueoPorCorreo,
  limpiarIntentosLogin,
  obtenerIpCliente,
  registrarIntentoFallido,
  validatePayloadSize,
} from "../shared/security";
import { storeFilesLocally, uploadFilesToCloudinary } from "../shared/uploads";
import {
  esErrorDeValidacion,
  changePasswordSchema,
  forgotPasswordSchema,
  loginSchema,
  parseBody,
  refreshTokenSchema,
  registerSchema,
  resetPasswordSchema,
} from "../shared/validators";

// --- CONFIGURACIÓN ---
const cognitoClient = new CognitoIdentityProviderClient({
  region: process.env.AWS_REGION || "us-east-1",
});
const USER_POOL_ID = process.env.COGNITO_USER_POOL_ID || "";
const CLIENT_ID = process.env.COGNITO_USER_POOL_CLIENT_ID || "";
const googleClient = new OAuth2Client(process.env.GOOGLE_CLIENT_ID);

// --- HELPERS ---

const getDeviceInfo = (event: APIGatewayProxyEventV2): string => {
  return (
    event.headers["user-agent"] ||
    event.headers["User-Agent"] ||
    "Dispositivo Desconocido"
  );
};

/**
 * Emite el par access + refresh para un usuario.
 *
 * La duracion de cada uno sale del entorno (JWT_ACCESS_TOKEN_EXPIRATION y
 * JWT_REFRESH_TOKEN_EXPIRATION) y cada tipo se firma con su propio secreto.
 * Antes se emitia un unico token de 30 dias que hacia de los dos.
 */
function emitirTokens(payload: {
  sub: string;
  email: string;
  role: string | null;
}) {
  return issueTokenPair({
    userId: payload.sub,
    email: payload.email,
    role: payload.role,
  });
}

function mapRoleToEnum(role: string): enum_roles {
  const mapped = ROLE_TO_ENUM[role] || ROLE_TO_ENUM[role.toUpperCase()] || ROLE_TO_ENUM[role.toLowerCase()];
  return (enum_roles as any)[mapped] || enum_roles.patient;
}

// HELPER: Resuelve el nombre del establecimiento.
// El formulario de registro omite `serviceName` cuando la farmacia pertenece a
// una cadena, por lo que sin este fallback el nombre comercial terminaba siendo
// el del representante legal y se mostraba como nombre de la farmacia en
// listados y notificaciones.
async function resolveBusinessName(
  prisma: any,
  body: any,
  representativeName: string,
): Promise<string> {
  if (body.serviceName) return body.serviceName;

  const uuidRegex =
    /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

  if (body.chainId && uuidRegex.test(body.chainId)) {
    const chain = await prisma.pharmacy_chains.findUnique({
      where: { id: body.chainId },
      select: { name: true },
    });
    if (chain?.name) return chain.name;
  }

  return representativeName;
}

/**
 * Correo de bienvenida para el paciente que se registra desde la app.
 *
 * Se dispara sin esperar (fire-and-forget) para no retrasar la respuesta del
 * registro. Importante: sendEmail NO lanza cuando el proveedor rechaza el
 * envio, devuelve false; por eso hay que mirar el booleano o el fallo pasa
 * inadvertido.
 */
async function sendPatientWelcomeEmail(
  to: string,
  userName: string,
): Promise<void> {
  try {
    const { sendEmail } = await import("../shared/email-adapter");
    const { generateWelcomeEmail } = await import("../shared/email");

    const sent = await sendEmail({
      to,
      subject: "¡Bienvenido a DOCALINK! 🎉",
      html: generateWelcomeEmail({ userName, userRole: "paciente" }),
    });

    if (sent) {
      console.log(`✅ [REGISTER] Email de bienvenida enviado a ${to}`);
    } else {
      console.error(
        `❌ [REGISTER] FALLO: no se pudo enviar el email de bienvenida a ${to}`,
      );
    }
  } catch (err: any) {
    console.error(
      `❌ [REGISTER] Error enviando email de bienvenida a ${to}:`,
      err?.message,
    );
  }
}

/**
 * Correo de bienvenida para el proveedor que registra un servicio desde la web.
 *
 * Es distinto al del paciente: la cuenta del proveedor queda pendiente, asi que
 * este correo da la bienvenida y avisa que la solicitud fue enviada y esta en
 * revision. La aprobacion se notifica despues desde el panel de admin con
 * generateRequestAcceptedEmail.
 */
async function sendProviderRequestSubmittedEmail(
  to: string,
  body: any,
): Promise<void> {
  try {
    const { sendEmail } = await import("../shared/email-adapter");
    const { generateProviderRequestSubmittedEmail } = await import(
      "../shared/email"
    );

    const categorySlug = body.type
      ? TYPE_TO_SLUG[body.type] || "doctor"
      : "doctor";
    const userRole = SLUG_TO_LABEL_ES[categorySlug] || "Proveedor";

    // Se saluda con el nombre del establecimiento, no con el del representante.
    const userName =
      body.serviceName ||
      body.name ||
      [body.firstName, body.lastName].filter(Boolean).join(" ") ||
      to.split("@")[0];

    const sent = await sendEmail({
      to,
      subject: "¡Bienvenido a DOCALINK! Tu solicitud fue enviada 🎉",
      html: generateProviderRequestSubmittedEmail({ userName, userRole }),
    });

    if (sent) {
      console.log(
        `✅ [REGISTER] Email de bienvenida/solicitud enviada a ${to} (${userRole})`,
      );
    } else {
      console.error(
        `❌ [REGISTER] FALLO: no se pudo enviar el email de solicitud enviada a ${to}`,
      );
    }
  } catch (err: any) {
    console.error(
      `❌ [REGISTER] Error enviando email de solicitud enviada a ${to}:`,
      err?.message,
    );
  }
}

/**
 * Busca la categoria de servicio por su slug.
 *
 * El catalogo arrastraba dos filas "Clinica" (slug `clinic` y slug `clinica`).
 * Esto se resolvia antes con un findFirst sobre un OR de ambos slugs y sin
 * orden, asi que Postgres podia devolver cualquiera de las dos: la misma
 * clinica acababa en una categoria distinta segun el registro, y cualquier
 * consulta que filtrara por un unico slug dejaba de encontrarla.
 *
 * Ahora se busca primero el slug exacto y solo si no existe se prueban sus
 * alias. El resultado deja de depender del orden fisico de las filas.
 */
async function buscarCategoriaDeServicio(
  prisma: any,
  categorySlug: string,
): Promise<{ id: number } | null> {
  const exacta = await prisma.service_categories.findFirst({
    where: { slug: categorySlug },
    select: { id: true },
  });
  if (exacta) return exacta;

  const alias = CATEGORY_SLUG_ALIASES[categorySlug];
  if (!alias || alias.length === 0) return null;

  return prisma.service_categories.findFirst({
    where: { slug: { in: alias } },
    orderBy: { id: "asc" },
    select: { id: true },
  });
}

// HELPER: Crea el perfil de proveedor
async function createProviderProfile(prisma: any, userId: string, body: any) {
  const providerId = randomUUID();

  let representativeName = body.name;
  if (!representativeName && (body.firstName || body.lastName)) {
    representativeName = [body.firstName, body.lastName]
      .filter(Boolean)
      .join(" ");
  }
  if (!representativeName) representativeName = "Usuario Proveedor";

  const businessName = await resolveBusinessName(
    prisma,
    body,
    representativeName,
  );

  const categorySlug = body.type ? TYPE_TO_SLUG[body.type] || "doctor" : "doctor";

  const category = await buscarCategoriaDeServicio(prisma, categorySlug);
  const categoryId = category ? category.id : null;

  const commissionFieldMap: Record<string, string> = {
    doctor: 'commission_doctor',
    pharmacy: 'commission_pharmacy',
    laboratory: 'commission_laboratory',
    ambulance: 'commission_ambulance',
    supplies: 'commission_supplies',
    clinica: 'commission_clinic',
    aesthetic: 'commission_aesthetic',
  };
  const commissionField = commissionFieldMap[categorySlug] || 'commission_doctor';
  const settings = await prisma.admin_settings.findFirst();
  const commissionPercentage = settings ? Number((settings as any)[commissionField] || 15.0) : 15.0;

  let yearsExp = 0;
  if (body.yearsOfExperience) {
    const parsedExp = parseInt(body.yearsOfExperience.toString(), 10);
    if (!isNaN(parsedExp)) yearsExp = parsedExp;
  }

  let specialtiesConnect = {};
  if (
    body.specialties &&
    Array.isArray(body.specialties) &&
    body.specialties.length > 0
  ) {
    specialtiesConnect = {
      connect: body.specialties.map((specialtyId: string) => ({
        id: specialtyId,
      })),
    };
  }

  // Validación de UUIDs
  const uuidRegex =
    /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
  const isValidCityId = body.cityId && uuidRegex.test(body.cityId);
  const isValidChainId = body.chainId && uuidRegex.test(body.chainId);

  // Crear Provider (Entidad Legal / Persona)
  await prisma.providers.create({
    data: {
      id: providerId,
      users: { connect: { id: userId } },

      commercial_name: businessName,
      verification_status: enum_verification.PENDING,
      description: body.description || "Perfil profesional",
      logo_url: null,

      ...(categoryId
        ? { service_categories: { connect: { id: categoryId } } }
        : {}),

      ...(isValidChainId
        ? { pharmacy_chains: { connect: { id: body.chainId } } }
        : {}),

      commission_percentage: commissionPercentage,

      years_of_experience: yearsExp,

      documents: body.documents ?? [],

      medical_center: body.medicalCenter || body.medical_center || null,
    },
  });

  //  Crear especialidades si se proporcionaron (usando provider_specialties)
  if (
    body.specialties &&
    Array.isArray(body.specialties) &&
    body.specialties.length > 0
  ) {
    const specialtyCreations = body.specialties.map((specialtyId: string) => {
      return prisma.provider_specialties.create({
        data: {
          provider_id: providerId,
          specialty_id: specialtyId,
          fee: body.price ? parseFloat(body.price.toString()) : 0,
        },
      });
    });

    await Promise.all(specialtyCreations);
  }

  // Datos Adicionales para la Sucursal
  const fullAddress = body.address || "Sin dirección registrada";

  let fee = null;
  if (body.price) {
    const parsed = parseFloat(body.price.toString());
    if (!isNaN(parsed)) fee = parsed;
  }

  console.log(`🔍 [REGISTER] Datos de sucursal a crear:`, {
    phone: body.phone,
    whatsapp: body.whatsapp,
    phone_contact: body.phone || body.whatsapp || null,
    address: body.address,
    fullAddress,
    cityId: body.cityId,
    isValidCityId,
  });

  // Crear Sucursal (Local Físico)
  try {
    const createdBranch = await prisma.provider_branches.create({
      data: {
        id: randomUUID(),

        providers: { connect: { id: providerId } },

        ...(isValidCityId ? { cities: { connect: { id: body.cityId } } } : {}),

        name: businessName,
        address_text: fullAddress,
        description: body.description || null,
        google_maps_url: body.googleMapsUrl || null,

        phone_contact: body.phone || body.whatsapp || null,
        email_contact: body.email,
        is_main: true,
        is_active: true,
      },
    });

    console.log(`✅ [REGISTER] Sucursal creada exitosamente:`, {
      branchId: createdBranch.id,
      providerId: providerId,
      phone: createdBranch.phone_contact,
      address: createdBranch.address_text,
      cityId: body.cityId,
    });
  } catch (branchError: any) {
    console.error(`❌ [REGISTER] ERROR al crear sucursal:`, {
      error: branchError.message,
      code: branchError.code,
      providerId,
      phone: body.phone,
      address: body.address,
      cityId: body.cityId,
    });
    throw branchError;
  }

  // Lógica Clínicas
  if (body.type === "clinic" || body.type === "clinica") {
    const clinicPhone = body.phone || "0000000000";
    await prisma.clinics.create({
      data: {
        id: randomUUID(),
        user_id: userId,
        name: businessName,
        address: fullAddress,
        phone: clinicPhone,
        whatsapp: body.whatsapp || clinicPhone,
        is_active: false,
      },
    });
  }

  console.log(
    `✅ [HELPER] Proveedor "${representativeName}" creado con éxito con ${body.specialties?.length || 0} especialidades.`,
  );

  return providerId;
}

// HELPER: Actualiza el perfil de un proveedor que ya existe (reintento de
// registro con el mismo correo). Antes esto solo tocaba `documents` cuando
// había archivos nuevos — un proveedor sin documentos (farmacia, estética,
// laboratorio, ambulancia, insumos) que reenviaba el formulario con datos
// nuevos (nombre del establecimiento, dirección, etc.) no guardaba nada,
// aunque la respuesta decía "solicitud enviada". Ahora siempre refleja los
// datos recién enviados y vuelve a marcar la solicitud como PENDING.
async function updateExistingProviderProfile(
  prisma: any,
  providerId: string,
  body: any,
  uploadedDocuments: any[],
) {
  let representativeName = body.name;
  if (!representativeName && (body.firstName || body.lastName)) {
    representativeName = [body.firstName, body.lastName]
      .filter(Boolean)
      .join(" ");
  }
  if (!representativeName) representativeName = "Usuario Proveedor";

  const businessName = await resolveBusinessName(
    prisma,
    body,
    representativeName,
  );

  const categorySlug = body.type ? TYPE_TO_SLUG[body.type] || "doctor" : "doctor";
  const category = await buscarCategoriaDeServicio(prisma, categorySlug);
  const categoryId = category ? category.id : null;

  let yearsExp = 0;
  if (body.yearsOfExperience) {
    const parsedExp = parseInt(body.yearsOfExperience.toString(), 10);
    if (!isNaN(parsedExp)) yearsExp = parsedExp;
  }

  const uuidRegex =
    /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
  const isValidChainId = body.chainId && uuidRegex.test(body.chainId);
  const isValidCityId = body.cityId && uuidRegex.test(body.cityId);

  await prisma.providers.update({
    where: { id: providerId },
    data: {
      commercial_name: businessName,
      description: body.description || "Perfil profesional",
      verification_status: enum_verification.PENDING,
      rejection_reason: null,
      ...(categoryId ? { category_id: categoryId } : {}),
      ...(isValidChainId ? { chain_id: body.chainId } : {}),
      years_of_experience: yearsExp,
      ...(uploadedDocuments.length > 0 ? { documents: uploadedDocuments } : {}),
      medical_center: body.medicalCenter || body.medical_center || null,
    },
  });

  // Reemplazar especialidades si se proporcionaron de nuevo
  if (
    body.specialties &&
    Array.isArray(body.specialties) &&
    body.specialties.length > 0
  ) {
    await prisma.provider_specialties.deleteMany({
      where: { provider_id: providerId },
    });
    await Promise.all(
      body.specialties.map((specialtyId: string) =>
        prisma.provider_specialties.create({
          data: {
            provider_id: providerId,
            specialty_id: specialtyId,
            fee: body.price ? parseFloat(body.price.toString()) : 0,
          },
        }),
      ),
    );
  }

  // Actualizar (o crear si faltara) la sucursal principal con los datos nuevos
  const fullAddress = body.address || "Sin dirección registrada";
  const mainBranch = await prisma.provider_branches.findFirst({
    where: { provider_id: providerId, is_main: true },
  });

  const branchData = {
    name: businessName,
    address_text: fullAddress,
    description: body.description || null,
    google_maps_url: body.googleMapsUrl || null,
    phone_contact: body.phone || body.whatsapp || null,
    email_contact: body.email,
    is_active: true,
    ...(isValidCityId ? { city_id: body.cityId } : {}),
  };

  if (mainBranch) {
    await prisma.provider_branches.update({
      where: { id: mainBranch.id },
      data: branchData,
    });
  } else {
    await prisma.provider_branches.create({
      data: {
        id: randomUUID(),
        provider_id: providerId,
        is_main: true,
        ...branchData,
      },
    });
  }

  console.log(
    `✅ [HELPER] Perfil de proveedor "${providerId}" actualizado con los datos del reintento de registro.`,
  );
}

// Helper para procesar invitación de clínica
async function processClinicInvitation(
  prisma: any,
  userId: string,
  userEmail: string,
  invitationToken: string | null | undefined,
  userName: string | null | undefined,
): Promise<void> {
  if (!invitationToken) {
    console.log(`⚠️ [REGISTER] No hay token de invitación — omitiendo asociación`);
    return;
  }

  try {
    console.log(
      `🔍 [REGISTER] Procesando invitación de clínica: ${invitationToken}`,
    );

    const invitation = await prisma.doctor_invitations.findFirst({
      where: {
        invitation_token: invitationToken,
        status: "pending",
        expires_at: { gte: new Date() },
        email: { equals: userEmail, mode: "insensitive" },
      },
      include: {
        clinics: true,
      },
    });

    if (!invitation || !invitation.clinic_id) {
      console.log(
        `⚠️ [REGISTER] Invitación no encontrada o inválida: ${invitationToken}`,
      );
      return;
    }

    console.log(`[INVITATION STATUS]`, JSON.stringify({
      id: invitation.id,
      clinicId: invitation.clinic_id,
      email: invitation.email,
      status: invitation.status,
      expiresAt: invitation.expires_at,
    }));

    const provider = await prisma.providers.findFirst({
      where: { user_id: userId },
    });

    if (!provider) {
      console.log(
        `⚠️ [REGISTER] Provider no encontrado para usuario ${userId}`,
      );
      return;
    }

    console.log(`[DOCTOR PROFILE]`, JSON.stringify({
      providerId: provider.id,
      commercialName: provider.commercial_name,
      verificationStatus: provider.verification_status,
    }));

    // Buscar asociación existente por user_id O por clinic_id + user_id null (invitación sin completar)
    const existingAssociation = await prisma.clinic_doctors.findFirst({
      where: {
        clinic_id: invitation.clinic_id,
        OR: [
          { user_id: userId },
          { user_id: null },
        ],
      },
    });

    if (existingAssociation) {
      if (existingAssociation.user_id === userId) {
        console.log(`⚠️ [REGISTER] Usuario ya está asociado a esta clínica — actualizando invitación`);
      } else {
        console.log(`⚠️ [REGISTER] Actualizando registro previo de clinic_doctors (user_id era null)`);
        await prisma.clinic_doctors.update({
          where: { id: existingAssociation.id },
          data: {
            user_id: userId,
            is_invited: false,
            is_active: true,
            invitation_token: null,
            invitation_expires_at: null,
          },
        });
      }
      await prisma.doctor_invitations.update({
        where: { id: invitation.id },
        data: { status: "accepted" },
      });
      console.log(`[ASSOCIATION]`, JSON.stringify({ clinicId: invitation.clinic_id, userId, status: 'ACTIVE' }));
      return;
    }

    await prisma.clinic_doctors.create({
      data: {
        id: randomUUID(),
        clinic_id: invitation.clinic_id,
        user_id: userId,
        is_invited: false,
        is_active: true,
      },
    });

    console.log(`[ASSOCIATION]`, JSON.stringify({ clinicId: invitation.clinic_id, userId, status: 'ACTIVE' }));

    await prisma.doctor_invitations.update({
      where: { id: invitation.id },
      data: { status: "accepted" },
    });

    console.log(
      `✅ [REGISTER] Médico asociado a clínica ${invitation.clinic_id} mediante invitación`,
    );
  } catch (error: any) {
    console.error(`❌ [REGISTER] Error al procesar invitación:`, error.message);
    throw error;
  }
}

// --- CONTROLLERS ---

/**
 * Traduce un error al responder.
 *
 * Si viene de datos mal formados por el cliente es un 400 con el detalle, no un
 * 500 generico: un correo mal escrito en "olvide mi contrasena" respondia
 * "Error al procesar solicitud" y el usuario no sabia que corregir.
 */
function respuestaDeError(
  error: unknown,
  mensajeGenerico: string,
): APIGatewayProxyResult {
  if (esErrorDeValidacion(error)) {
    const detalle = error instanceof Error ? error.message : "";
    console.warn(`[AUTH] Datos invalidos: ${detalle}`);
    return errorResponse(
      "Revisa los datos ingresados: alguno no tiene el formato correcto.",
      400,
      undefined,
      undefined,
      "INVALID_INPUT",
    );
  }
  return internalErrorResponse(mensajeGenerico);
}

export async function register(
  event: APIGatewayProxyEventV2,
): Promise<APIGatewayProxyResult> {
  try {
    console.log("📝 [REGISTER] Procesando registro de usuario");

    const contentType =
      event.headers["content-type"] ||
      event.headers["Content-Type"] ||
      event.headers["CONTENT-TYPE"] ||
      "";

    const isMultipart = isMultipartContentType(contentType);
    validatePayloadSize(event, isMultipart ? 25 * 1024 * 1024 : 200 * 1024);

    // 🔍 DEBUG: Ver headers y body
    console.log("🔍 [REGISTER] Content-Type:", contentType);
    console.log("🔍 [REGISTER] Is Multipart:", isMultipart);
    console.log("🔍 [REGISTER] Body length:", event.body?.length || 0);
    console.log("🔍 [REGISTER] Is Base64:", (event as any).isBase64Encoded);
    console.log("🔍 [REGISTER] Body preview:", event.body?.substring(0, 200));

    let body: any;
    let uploadedDocuments: any[] = [];

    if (isMultipart) {
      console.log("🔍 [REGISTER] Intentando parsear multipart...");
      let parsed: any;
      let parseSuccess = false;

      try {
        parsed = await parseMultipartBody({
          body: event.body || undefined,
          isBase64Encoded: (event as any).isBase64Encoded,
          headers: event.headers as any,
          limits: { fileSize: 15 * 1024 * 1024, files: 20, fields: 200 },
        });
        parseSuccess = true;
      } catch (multipartError: any) {
        console.error(
          "❌ [REGISTER] Error al parsear multipart:",
          multipartError.message,
        );
      }

      if (parseSuccess && parsed && Object.keys(parsed.fields).length > 0) {
        console.log("🔍 [REGISTER] Parsing completado");
        console.log("🔍 [REGISTER] Archivos encontrados:", parsed.files.length);

        const f = parsed.fields;

        // 🔍 DEBUG: Ver qué campos llegaron
        console.log(
          "🔍 [REGISTER] Campos parseados del FormData:",
          Object.keys(f),
        );
        console.log("📧 [REGISTER] Email recibido:", f["email"]);
        console.log(
          "🔑 [REGISTER] Password recibido:",
          f["password"] ? "***" : undefined,
        );

        const specialtiesRaw = f["specialties"];
        const specialties = Array.isArray(specialtiesRaw)
          ? specialtiesRaw
          : specialtiesRaw
            ? [specialtiesRaw]
            : undefined;

        body = registerSchema.parse({
          email: f["email"],
          password: f["password"],
          firstName: f["firstName"],
          lastName: f["lastName"],
          name: f["name"],
          serviceName: f["serviceName"],
          yearsOfExperience: f["yearsOfExperience"],
          phone: f["phone"],
          role: f["role"],
          address: f["address"],
          cityId: f["cityId"],
          city: f["city"],
          description: f["description"],
          price: f["price"],
          chainId: f["chainId"],
          type: f["type"],
          specialties,
          whatsapp: f["whatsapp"],
          invitationToken: f["invitationToken"],
        });

        // Si falla la subida a Cloudinary, el error se propagará al catch principal
        uploadedDocuments = await uploadFilesToCloudinary({
          files: parsed.files.map((x: any) => ({
            fieldname: x.fieldname,
            filename: x.filename,
            mimetype: x.mimetype,
            buffer: x.buffer,
            size: x.size,
          })),
        });
      } else {
        // Fallback a JSON si no es multipart o no tiene campos
        console.log("⚠️ [REGISTER] Intentando parsear como JSON...");
        body = parseBody(event.body, registerSchema);
        uploadedDocuments = [];
      }
    } else {
      body = parseBody(event.body, registerSchema);
    }

    const prisma = getPrismaClient();
    const requestedRole = body.role
      ? mapRoleToEnum(body.role)
      : enum_roles.patient;

    const isLocalDev =
      process.env.STAGE === "dev" ||
      process.env.NODE_ENV === "development" ||
      !CLIENT_ID ||
      !USER_POOL_ID;

    // Normalizar email para evitar duplicados por mayúsculas/minúsculas
    const normalizedEmail = body.email.trim().toLowerCase();
    body.email = normalizedEmail;

    const existingUser = await prisma.users.findFirst({
      where: { email: { equals: normalizedEmail, mode: 'insensitive' } },
    });

    if (existingUser) {
      if (requestedRole === enum_roles.provider) {
        // Si el usuario registrado existente es una cuenta social (no tiene hash local y/o tiene google_id/apple_id)
        if (!existingUser.password_hash || existingUser.google_id || existingUser.apple_id) {
          return unauthorizedResponse(
            "El correo electrónico ya está registrado mediante una cuenta de Google/Apple. Por favor, utiliza un correo diferente para tu registro profesional."
          );
        }

        if (isLocalDev) {
          const ok = await bcrypt.compare(
            body.password,
            existingUser.password_hash,
          );
          if (!ok) {
            return unauthorizedResponse(
              "El correo electrónico ya está registrado. Si es tu cuenta, ingresa la contraseña correcta para asociar tu perfil profesional."
            );
          }
        } else {
          try {
            await cognitoClient.send(
              new InitiateAuthCommand({
                AuthFlow: "USER_PASSWORD_AUTH",
                ClientId: CLIENT_ID,
                AuthParameters: {
                  USERNAME: body.email,
                  PASSWORD: body.password,
                },
              }),
            );
          } catch (err: any) {
            if (err?.name === "UserNotConfirmedException") {
              return errorResponse(
                "Usuario no confirmado. Por favor confirma tu email.",
                403,
              );
            }
            return unauthorizedResponse(
              "El correo electrónico ya está registrado. Si es tu cuenta, ingresa la contraseña correcta para asociar tu perfil profesional."
            );
          }
        }

        if (existingUser.role !== enum_roles.provider) {
          await prisma.users.update({
            where: { id: existingUser.id },
            data: { role: enum_roles.provider },
          });
        }

        const existingProvider = await prisma.providers.findFirst({
          where: { user_id: existingUser.id },
          select: { id: true },
        });

        if (!existingProvider) {
          const providerId = await createProviderProfile(
            prisma,
            existingUser.id,
            {
              ...body,
              documents: uploadedDocuments,
            },
          );
          const existingUserInvitationToken =
            body.invitationToken ||
            event.queryStringParameters?.invitationToken ||
            null;
          if (existingUserInvitationToken) {
            const existingUserName =
              body.name ||
              [body.firstName, body.lastName].filter(Boolean).join(" ") ||
              null;
            await processClinicInvitation(
              prisma,
              existingUser.id,
              existingUser.email,
              existingUserInvitationToken,
              existingUserName,
            );
          }
          // Bienvenida + aviso de solicitud enviada (queda pendiente de aprobación)
          void sendProviderRequestSubmittedEmail(existingUser.email, body);

          return successResponse(
            {
              userId: existingUser.id,
              email: existingUser.email,
              providerId,
              message: "Solicitud enviada exitosamente",
            },
            201,
          );
        }

        await updateExistingProviderProfile(
          prisma,
          existingProvider.id,
          body,
          uploadedDocuments,
        );

        if (body.type === "clinic" || body.type === "clinica") {
          const existingClinic = await prisma.clinics.findFirst({
            where: { user_id: existingUser.id },
            select: { id: true },
          });
          if (!existingClinic) {
            const representativeName =
              body.name ||
              [body.firstName, body.lastName].filter(Boolean).join(" ") ||
              "Usuario Proveedor";
            const businessName = body.serviceName || representativeName;
            const fullAddress = body.address || "Sin dirección registrada";
            await prisma.clinics.create({
              data: {
                id: randomUUID(),
                user_id: existingUser.id,
                name: businessName,
                address: fullAddress,
                phone: body.phone || "0000000000",
                whatsapp: (body as any).whatsapp || body.phone || "0000000000",
                is_active: false,
              },
            });
          }
        }

        // Procesar invitación de clínica si existe token (Caso A: doctor ya registrado)
        const existingUserInvitationToken =
          body.invitationToken ||
          event.queryStringParameters?.invitationToken ||
          null;
        if (existingUserInvitationToken) {
          const existingUserName =
            body.name ||
            [body.firstName, body.lastName].filter(Boolean).join(" ") ||
            null;
          await processClinicInvitation(
            prisma,
            existingUser.id,
            existingUser.email,
            existingUserInvitationToken,
            existingUserName,
          );
        }

        return successResponse(
          {
            userId: existingUser.id,
            email: existingUser.email,
            providerId: existingProvider.id,
            message: "Solicitud reenviada exitosamente",
          },
          200,
        );
      }

      return errorResponse("El usuario ya existe", 409);
    }

    if (isLocalDev) {
      console.log("🔧 [REGISTER] Modo desarrollo local");

      const passwordHash = await bcrypt.hash(body.password, 10);
      const userRole = requestedRole;

      const user = await prisma.users.create({
        data: {
          id: randomUUID(),
          email: body.email,
          password_hash: passwordHash,
          role: userRole,
          is_active: true,
        },
      });

      if (userRole === enum_roles.patient) {
        const fullName =
          [body.firstName, body.lastName].filter(Boolean).join(" ") ||
          body.email;
        await prisma.patients.create({
          data: {
            id: randomUUID(),
            user_id: user.id,
            full_name: fullName,
            phone: body.phone || null,
          },
        });

        // Bienvenida al paciente (no bloquea la respuesta del registro)
        void sendPatientWelcomeEmail(user.email, fullName);

      } else if (userRole === enum_roles.provider) {
        await createProviderProfile(prisma, user.id, {
          ...body,
          documents: uploadedDocuments,
        });

        // Bienvenida + aviso de solicitud enviada (queda pendiente de aprobación)
        void sendProviderRequestSubmittedEmail(user.email, body);

        const invitationToken =
          body.invitationToken ||
          event.queryStringParameters?.invitationToken ||
          null;
        console.log(`[AUDIT REGISTER] invitationToken=${invitationToken ? 'presente' : 'ausente'}, body keys=${Object.keys(body).join(',')}`);
        if (invitationToken) {
          const userName =
            body.name ||
            [body.firstName, body.lastName].filter(Boolean).join(" ") ||
            null;
          await processClinicInvitation(
            prisma,
            user.id,
            user.email,
            invitationToken,
            userName,
          );
        }
      }

      console.log(`[AUDIT REGISTER] Usuario creado exitosamente: id=${user.id}, email=${user.email}, role=${user.role}`);
      return successResponse(
        {
          userId: user.id,
          email: user.email,
          message: "Usuario registrado exitosamente",
        },
        201,
      );
    }

    const signUpCommand = new SignUpCommand({
      ClientId: CLIENT_ID,
      Username: body.email,
      Password: body.password,
      UserAttributes: [
        { Name: "email", Value: body.email },
        ...(body.phone ? [{ Name: "phone_number", Value: body.phone }] : []),
      ],
    });

    const cognitoResponse = await cognitoClient.send(signUpCommand);
    const cognitoSub = cognitoResponse.UserSub || randomUUID();
    const userRole = requestedRole;

    const user = await prisma.users.create({
      data: {
        id: cognitoSub,
        email: body.email,
        password_hash: "",
        role: userRole,
      },
    });

    if (userRole === enum_roles.patient) {
      const fullName =
        [body.firstName, body.lastName].filter(Boolean).join(" ") || body.email;
      await prisma.patients.create({
        data: {
          id: randomUUID(),
          user_id: user.id,
          full_name: fullName,
          phone: body.phone || null,
        },
      });

      // Bienvenida al paciente (no bloquea la respuesta del registro)
      void sendPatientWelcomeEmail(user.email, fullName);

    } else if (userRole === enum_roles.provider) {
      await createProviderProfile(prisma, user.id, {
        ...body,
        documents: uploadedDocuments,
      });

      // Bienvenida + aviso de solicitud enviada (queda pendiente de aprobación)
      void sendProviderRequestSubmittedEmail(user.email, body);

      const invitationToken =
        body.invitationToken ||
        event.queryStringParameters?.invitationToken ||
        null;
      console.log(`[AUDIT REGISTER COGNITO] invitationToken=${invitationToken ? 'presente' : 'ausente'}`);
      if (invitationToken) {
        const userName =
          body.name ||
          [body.firstName, body.lastName].filter(Boolean).join(" ") ||
          null;
        await processClinicInvitation(
          prisma,
          user.id,
          user.email,
          invitationToken,
          userName,
        );
      }
    }

    console.log(`[AUDIT REGISTER COGNITO] Usuario creado: id=${user.id}, email=${user.email}, role=${user.role}`);
    return successResponse(
      {
        userId: user.id,
        email: user.email,
        message:
          "Usuario registrado exitosamente. Por favor confirma tu email.",
      },
      201,
    );
  } catch (error: any) {
    console.error("❌ [REGISTER] Error al registrar usuario:", error.message);
    if (error.stack) console.error(error.stack);
    if (error.message.includes("Validation error"))
      return errorResponse(error.message, 400);
    if (error.message === "Payload too large")
      return errorResponse("Payload too large", 413);
    if (error.name === "UsernameExistsException")
      return errorResponse("El usuario ya existe", 409);
    if (error.code === "P2002")
      return errorResponse("El usuario ya existe", 409);
    return respuestaDeError(error, "Error al registrar usuario: " + error.message);
  }
}

export async function login(
  event: APIGatewayProxyEventV2,
): Promise<APIGatewayProxyResult> {
  try {
    console.log("🔐 [LOGIN] Procesando inicio de sesión");
    const body = parseBody(event.body, loginSchema);

    // Freno a la fuerza bruta: tras varios fallos seguidos se bloquea un rato.
    // Mismo criterio que "olvide mi contrasena", pero contando por correo + IP.
    const ipCliente = obtenerIpCliente(event);
    const freno = comprobarIntentosLogin(body.email, ipCliente);
    if (freno.bloqueado) {
      const minutos = Math.ceil(freno.esperaSegundos / 60);
      console.warn(
        `⚠️ [LOGIN] Demasiados intentos fallidos para ${body.email} desde ${ipCliente}. Faltan ${freno.esperaSegundos}s.`,
      );
      // El codigo permite que la app y el panel ofrezcan recuperar la
      // contrasena en vez de solo mostrar el error: el caso tipico de
      // bloquearse es haber olvidado la clave.
      return errorResponse(
        `Demasiados intentos fallidos. Vuelve a intentarlo en ${minutos} ${minutos === 1 ? "minuto" : "minutos"}, o recupera tu contraseña.`,
        429,
        undefined,
        event,
        "TOO_MANY_ATTEMPTS",
      );
    }
    const isLocalDev =
      process.env.STAGE === "dev" ||
      process.env.NODE_ENV === "development" ||
      !CLIENT_ID ||
      !USER_POOL_ID;

    if (isLocalDev) {
      console.log("🔧 [LOGIN] Modo desarrollo local");
      const prisma = getPrismaClient();

      // Usar LOWER para comparación case-insensitive
      const normalizedLoginEmail = body.email.trim().toLowerCase();
      const users = await prisma.$queryRaw<any[]>`
        SELECT id, email, password_hash, role, is_active
        FROM users WHERE LOWER(email) = ${normalizedLoginEmail} LIMIT 1
      `;
      const user = users[0] || null;

      if (!user) {
        console.log(`[AUDIT LOGIN] Usuario no encontrado: ${normalizedLoginEmail}`);
        const pendingInvite = await prisma.doctor_invitations.findFirst({
          where: { email: { equals: normalizedLoginEmail, mode: 'insensitive' }, status: 'pending' },
          select: { id: true },
        });
        if (pendingInvite) {
          console.log(`[AUDIT LOGIN] Invitación pendiente encontrada para ${normalizedLoginEmail} — retornando INVITED_NOT_REGISTERED`);
          return unauthorizedResponse(
            "Has sido invitado, pero aún debes completar tu registro antes de iniciar sesión.",
            "INVITED_NOT_REGISTERED",
          );
        }
        console.log(`[AUDIT LOGIN] Sin invitación pendiente para ${normalizedLoginEmail} — retornando USER_NOT_FOUND`);
        registrarIntentoFallido(body.email, ipCliente);
        return unauthorizedResponse(
          "No existe una cuenta registrada con este correo electrónico.",
          "USER_NOT_FOUND",
        );
      }
      console.log(`[AUDIT LOGIN] Usuario encontrado: id=${user.id}, email=${user.email}, role=${user.role}, is_active=${user.is_active}`);

      const isProduction =
        process.env.STAGE === "prod" || process.env.NODE_ENV === "production";
      const isDevelopment = !isProduction;

      if (!user.is_active && !isDevelopment)
        return unauthorizedResponse("La cuenta de usuario está inactiva", "USER_INACTIVE");
      if (!user.password_hash) {
        registrarIntentoFallido(body.email, ipCliente);
        return unauthorizedResponse("Credenciales inválidas");
      }

      const passwordMatch = await bcrypt.compare(
        body.password,
        user.password_hash,
      );

      if (!passwordMatch) {
        registrarIntentoFallido(body.email, ipCliente);
        return unauthorizedResponse("Credenciales inválidas", "WRONG_PASSWORD");
      }

      let patientInfo = null;
      if (user.role === enum_roles.patient) {
        patientInfo = await prisma.patients.findFirst({
          where: { user_id: user.id },
          select: { full_name: true, phone: true },
        });
      }

      let providerInfo = null;
      let serviceType = null;

      if (user.role === enum_roles.provider) {
        // NOTA: antes esto le daba prioridad absoluta a una fila en la tabla
        // legacy `clinics` (si existía, aunque fuera de una solicitud vieja
        // ya abandonada) por encima del perfil real en `providers` — así que
        // un usuario que después se registró y fue aprobado como otro tipo
        // (ej. Centro Estético) seguía entrando siempre como "clinics".
        // Ahora se resuelve siempre por la categoría real en `providers`,
        // que es la única fuente de verdad del tipo de proveedor.
        const typeToSlug: Record<string, string> = {
          doctor: "doctor",
          pharmacy: "pharmacy",
          lab: "laboratory",
          laboratory: "laboratory",
          ambulance: "ambulance",
          supplies: "supplies",
          clinic: "clinica",
          clinica: "clinica",
        };

        let provider: any = null;

        if (body.type) {
          const typeKey = body.type.toLowerCase();
          const categorySlug = typeToSlug[typeKey] ?? typeKey;

          provider = await prisma.providers.findFirst({
            where: {
              user_id: user.id,
              service_categories: {
                slug: {
                  in: [
                    categorySlug,
                    ...(categorySlug === "clinica" ? ["clinic"] : []),
                    ...(categorySlug === "clinic" ? ["clinica"] : []),
                  ]
                }
              },
            },
            include: {
              service_categories: { select: { slug: true, name: true } },
              pharmacy_chains: true,
            },
            orderBy: { id: "desc" },
          });
        }

        if (!provider) {
          provider = await prisma.providers.findFirst({
            where: {
              user_id: user.id,
            },
            include: {
              service_categories: { select: { slug: true, name: true } },
              pharmacy_chains: true,
            },
            orderBy: { id: "desc" },
          });
        }

        if (provider) {
          if (!isProviderApproved(provider.verification_status)) {
            return unauthorizedResponse(
              "Tu cuenta está en proceso de verificación. Debes esperar a ser aprobado para ingresar.",
              "VERIFICATION_PENDING",
            );
          }
          if (provider.verification_status === enum_verification.REJECTED) {
            return unauthorizedResponse(
              "Tu solicitud de registro fue rechazada. Contacta al administrador.",
              "REGISTRATION_REJECTED",
            );
          }

          const isChainMember =
            !!provider.chain_id && !!provider.pharmacy_chains;
          const chain = provider.pharmacy_chains;

          providerInfo = {
            id: provider.id,
            commercialName:
              isChainMember && chain ? chain.name : provider.commercial_name,
            logoUrl:
              isChainMember && chain
                ? chain.logo_url || null
                : provider.logo_url,
            isChainMember: isChainMember,
            chainName: isChainMember && chain ? chain.name : null,
            chainLogo: isChainMember && chain ? chain.logo_url : null,
          };

          serviceType = provider.service_categories?.slug || null;
        }
      }

      // Credenciales correctas: el contador de fallos se borra.
      limpiarIntentosLogin(body.email, ipCliente);

      const tokens = emitirTokens({
        sub: user.id,
        email: user.email,
        role: user.role,
      });

      // La sesion guarda la huella del REFRESH token, no el access.
      //
      // El refresh es el credencial de larga duracion y el unico que se
      // comprueba contra la base (en /auth/refresh), asi que es el que permite
      // revocar. Antes se guardaba el access token: revocar una sesion escribia
      // revoked_at y nadie lo leia nunca, de modo que resetear la contrasena no
      // echaba a nadie.
      //
      // Esto va fuera del try/catch a proposito: si no se puede crear la
      // sesion, el refresh no funcionara, y es mejor fallar el login ahora que
      // dejar al usuario con una sesion que se corta sola en una hora.
      const expiresAt = new Date();
      expiresAt.setSeconds(expiresAt.getSeconds() + tokens.refreshExpiresIn);

      await prisma.sessions.create({
        data: {
          id: randomUUID(),
          user_id: user.id,
          token: hashToken(tokens.refreshToken),
          device_info: getDeviceInfo(event),
          expires_at: expiresAt,
        },
      });

      try {

        const thirtyDaysAgo = new Date();
        thirtyDaysAgo.setDate(thirtyDaysAgo.getDate() - 30);

        prisma.sessions
          .deleteMany({
            where: { expires_at: { lt: thirtyDaysAgo } },
          })
          .catch((err) => console.error("⚠️ [LOGIN] Error limpieza:", err));
      } catch (sessionError) {
        console.error("❌ [LOGIN] Error guardando sesión:", sessionError);
      }

      const normalizedRole = user.role
        ? String(user.role).toLowerCase()
        : "patient";
      const normalizedServiceType = normalizeProviderServiceType(serviceType);

      let firstName = "";
      let lastName = "";
      if (patientInfo && patientInfo.full_name) {
        const nameParts = patientInfo.full_name.trim().split(/\s+/);
        firstName = nameParts[0] || "";
        lastName = nameParts.slice(1).join(" ") || "";
      }

      const responseData: any = {
        // `token` e `idToken` quedan por compatibilidad con clientes que leen
        // esos nombres; los que valen son accessToken y refreshToken.
        token: tokens.accessToken,
        accessToken: tokens.accessToken,
        refreshToken: tokens.refreshToken,
        idToken: tokens.accessToken,
        expiresIn: tokens.expiresIn,
        refreshExpiresIn: tokens.refreshExpiresIn,
        user: {
          id: user.id,
          userId: user.id,
          email: user.email,
          role: normalizedRole,
          profilePictureUrl: user.profile_picture_url,
          firstName: firstName,
          lastName: lastName,
          name: patientInfo?.full_name || providerInfo?.commercialName || "",
          phone: patientInfo?.phone || null,
        },
      };

      if (providerInfo) {
        responseData.user.name = providerInfo.commercialName;
        responseData.user.provider = providerInfo;
      }

      if (normalizedServiceType) {
        responseData.user.serviceType = normalizedServiceType;
        responseData.user.tipo = normalizedServiceType;
      } else if (providerInfo) {
        responseData.user.tipo = null;
      }

      return successResponse(responseData);
    }

    console.log("🔐 [LOGIN] Autenticando con Cognito");
    const authCommand = new InitiateAuthCommand({
      ClientId: CLIENT_ID,
      AuthFlow: "USER_PASSWORD_AUTH",
      AuthParameters: { USERNAME: body.email, PASSWORD: body.password },
    });

    const response = await cognitoClient.send(authCommand);
    return successResponse({
      accessToken: response.AuthenticationResult?.AccessToken,
      refreshToken: response.AuthenticationResult?.RefreshToken,
      idToken: response.AuthenticationResult?.IdToken,
      expiresIn: response.AuthenticationResult?.ExpiresIn,
    });
  } catch (error: any) {
    console.error("❌ [LOGIN] Error:", error.message);
    if (error.name === "NotAuthorizedException")
      return unauthorizedResponse("Credenciales inválidas");
    return respuestaDeError(error, "Error al iniciar sesión");
  }
}

export async function logout(
  event: APIGatewayProxyEventV2,
): Promise<APIGatewayProxyResult> {
  try {
    const prisma = getPrismaClient();

    // La sesion se identifica por el refresh token, que es lo que se guarda.
    // Antes se buscaba por el access token y nunca coincidia con nada, asi que
    // cerrar sesion no revocaba nada en el servidor.
    let refreshToken: string | undefined;
    try {
      const body = typeof event.body === "string" ? JSON.parse(event.body) : event.body;
      if (body?.refreshToken && typeof body.refreshToken === "string") {
        refreshToken = body.refreshToken;
      }
    } catch {
      // Cuerpo ausente o ilegible: se sigue con el camino de abajo.
    }

    if (refreshToken) {
      const revocadas = await prisma.sessions.updateMany({
        where: { token: hashToken(refreshToken), revoked_at: null },
        data: { revoked_at: new Date() },
      });
      console.log(`[LOGOUT] ${revocadas.count} sesion(es) revocadas por refresh token`);
    } else {
      // Cliente antiguo que no manda el refresh: no se sabe cual de sus
      // sesiones cerrar, asi que se cierran todas. Es lo que espera quien
      // pulsa "cerrar sesion", y nunca deja una sesion viva por error.
      const accessToken = event.headers.authorization?.replace("Bearer ", "");
      const claims = accessToken ? verifyJWT(accessToken, "access") : null;
      if (claims?.sub) {
        const revocadas = await prisma.sessions.updateMany({
          where: { user_id: String(claims.sub), revoked_at: null },
          data: { revoked_at: new Date() },
        });
        console.log(`[LOGOUT] ${revocadas.count} sesion(es) revocadas por usuario`);
      }
    }

    return successResponse({ message: "Sesión cerrada exitosamente" });
  } catch (error) {
    return successResponse({ message: "Sesión cerrada" });
  }
}

export async function refresh(
  event: APIGatewayProxyEventV2,
): Promise<APIGatewayProxyResult> {
  try {
    const body = parseBody(event.body, refreshTokenSchema);
    const refreshToken = body.refreshToken;
    const isLocalDev =
      process.env.STAGE === "dev" ||
      process.env.NODE_ENV === "development" ||
      !CLIENT_ID ||
      !USER_POOL_ID;

    if (isLocalDev) {
      // Se verifica la FIRMA, no solo el contenido. Antes se hacia
      // base64-decode del payload y se emitia un token nuevo para el usuario
      // que dijera: bastaba fabricar un "refresh token" con el id de otra
      // persona para recibir una sesion valida como esa persona.
      // Tiene que ser un refresh token de verdad: un access token no sirve
      // para renovar, y asi su vida corta significa algo.
      const decoded = verifyJWT(refreshToken, "refresh");
      if (!decoded) {
        return unauthorizedResponse("Token invalido o expirado");
      }

      const prisma = getPrismaClient();
      const user = await prisma.users.findFirst({
        where: { OR: [{ id: decoded.sub }, { email: decoded.email }] },
      });

      if (!user) return unauthorizedResponse("Usuario no encontrado");

      if (!user.is_active) {
        return unauthorizedResponse("La cuenta esta desactivada");
      }

      // La firma del token no basta: hay que comprobar que la sesion siga
      // viva. Es lo que hace que revocar signifique algo — al resetear o
      // cambiar la contrasena se marcan todas las sesiones como revocadas, y
      // a partir de aqui dejan de poder renovarse.
      const sesion = await prisma.sessions.findFirst({
        where: {
          user_id: user.id,
          token: hashToken(refreshToken),
          revoked_at: null,
          expires_at: { gt: new Date() },
        },
        select: { id: true },
      });

      if (!sesion) {
        console.warn(
          `[REFRESH] Sesion no encontrada, revocada o vencida para ${user.email}`,
        );
        return unauthorizedResponse("La sesión ya no es válida. Inicia sesión de nuevo.");
      }

      const normalizedRole = user.role
        ? String(user.role).toLowerCase()
        : "patient";
      const tokens = emitirTokens({
        sub: user.id,
        email: user.email,
        role: user.role,
      });

      let serviceType = null;
      let providerInfo = null;
      if (user.role === enum_roles.provider) {
        // Ver nota en login(): ya no se le da prioridad a la tabla legacy `clinics`.
        const provider = await prisma.providers.findFirst({
          where: {
            user_id: user.id,
            verification_status: { in: [enum_verification.APPROVED, enum_verification.PENDING] },
          },
          include: {
            service_categories: { select: { slug: true } },
            pharmacy_chains: true,
          },
          orderBy: { id: "desc" },
        });
        if (provider) {
          serviceType = provider.service_categories?.slug;
          const isChainMember =
            !!provider.chain_id && !!provider.pharmacy_chains;
          const chain = provider.pharmacy_chains;
          providerInfo = {
            id: provider.id,
            commercialName:
              isChainMember && chain ? chain.name : provider.commercial_name,
            logoUrl:
              isChainMember && chain
                ? chain.logo_url || null
                : provider.logo_url,
            isChainMember: isChainMember,
            chainName: isChainMember && chain ? chain.name : null,
            chainLogo: isChainMember && chain ? chain.logo_url : null,
          };
        }
      }
      const normalizedServiceType = normalizeProviderServiceType(serviceType);

      // El refresh se rota, asi que la fila tiene que apuntar al nuevo. Si no,
      // la siguiente renovacion no encontraria la sesion.
      const nuevaCaducidad = new Date();
      nuevaCaducidad.setSeconds(
        nuevaCaducidad.getSeconds() + tokens.refreshExpiresIn,
      );
      await prisma.sessions.update({
        where: { id: sesion.id },
        data: {
          token: hashToken(tokens.refreshToken),
          expires_at: nuevaCaducidad,
        },
      });

      const responseData: any = {
        token: tokens.accessToken,
        accessToken: tokens.accessToken,
        // El refresh tambien se rota: cada renovacion entrega un par nuevo.
        refreshToken: tokens.refreshToken,
        expiresIn: tokens.expiresIn,
        refreshExpiresIn: tokens.refreshExpiresIn,
        user: {
          id: user.id,
          userId: user.id,
          email: user.email,
          role: normalizedRole,
        },
      };

      if (normalizedServiceType) {
        responseData.user.serviceType = normalizedServiceType;
        responseData.user.tipo = normalizedServiceType;
      }

      if (providerInfo) {
        responseData.user.name = providerInfo.commercialName;
        responseData.user.provider = providerInfo;
      }

      return successResponse(responseData);
    }

    const authCommand = new InitiateAuthCommand({
      ClientId: CLIENT_ID,
      AuthFlow: "REFRESH_TOKEN_AUTH",
      AuthParameters: { REFRESH_TOKEN: refreshToken },
    });
    const response = await cognitoClient.send(authCommand);
    return successResponse({
      accessToken: response.AuthenticationResult?.AccessToken,
      refreshToken: refreshToken,
      idToken: response.AuthenticationResult?.IdToken,
      expiresIn: response.AuthenticationResult?.ExpiresIn,
    });
  } catch (error: any) {
    if (!esErrorDeValidacion(error)) logger.error("Error in refresh", error);
    return respuestaDeError(error, "Error al refrescar token");
  }
}

export async function me(
  event: APIGatewayProxyEventV2,
): Promise<APIGatewayProxyResult> {
  console.log("👤 [ME] Obteniendo info usuario");
  const authResult = await requireAuth(event);
  if ("statusCode" in authResult) return authResult;

  const prisma = getPrismaClient();
  const user = await prisma.users.findUnique({
    where: { id: authResult.user.id },
    select: {
      id: true,
      email: true,
      role: true,
      profile_picture_url: true,
      is_active: true,
      created_at: true,
    },
  });

  if (!user) return notFoundResponse("Usuario no encontrado");

  const normalizedRole = user.role
    ? String(user.role).toLowerCase()
    : "patient";
  const responseData: any = {
    id: user.id,
    userId: user.id,
    email: user.email,
    role: normalizedRole,
    profilePictureUrl: user.profile_picture_url,
    isActive: user.is_active,
    createdAt: user.created_at,
  };

  if (user.role === enum_roles.provider) {
    // Ver nota en login(): ya no se le da prioridad a la tabla legacy `clinics`.
    // Buscar provider incluyendo null como PENDING
    const provider = await prisma.providers.findFirst({
      where: {
        user_id: user.id,
        OR: [
          { verification_status: { in: [enum_verification.APPROVED, enum_verification.PENDING] } },
          { verification_status: null }, // Tratar null como PENDING
        ],
      },
      include: {
        service_categories: { select: { slug: true, name: true } },
        pharmacy_chains: true,
      },
      orderBy: { id: "desc" },
    });

    if (provider) {
      const normalizedServiceType = normalizeProviderServiceType(
        provider.service_categories?.slug || null,
      );

      const isChainMember = !!provider.chain_id && !!provider.pharmacy_chains;
      const chain = provider.pharmacy_chains;
      const displayName =
        isChainMember && chain ? chain.name : provider.commercial_name;
      const displayLogo =
        isChainMember && chain ? chain.logo_url || null : provider.logo_url;

      if (normalizedServiceType) {
        responseData.serviceType = normalizedServiceType;
        responseData.tipo = normalizedServiceType;
      }
      responseData.name = displayName;
      responseData.provider = {
        id: provider.id,
        commercialName: displayName,
        logoUrl: displayLogo,
        isChainMember: isChainMember,
        chainName: isChainMember && chain ? chain.name : null,
        chainLogo: isChainMember && chain ? chain.logo_url : null,
      };
    }
  }

  return successResponse(responseData);
}

export async function changePassword(
  event: APIGatewayProxyEventV2,
): Promise<APIGatewayProxyResult> {
  const authResult = await requireAuth(event);
  if ("statusCode" in authResult) return authResult;

  try {
    const body = parseBody(event.body, changePasswordSchema);
    const isLocalDev =
      process.env.STAGE === "dev" ||
      process.env.NODE_ENV === "development" ||
      !CLIENT_ID ||
      !USER_POOL_ID;

    // Lógica para base de datos local
    if (isLocalDev) {
      const prisma = getPrismaClient();
      const user = await prisma.users.findUnique({
        where: { id: authResult.user.id },
      });

      if (!user || !user.password_hash) {
        return errorResponse(
          "Usuario no encontrado o no tiene contraseña registrada",
          400,
        );
      }

      const passwordMatch = await bcrypt.compare(
        body.currentPassword,
        user.password_hash,
      );
      if (!passwordMatch) {
        return errorResponse("La contraseña actual es incorrecta", 400);
      }

      const newPasswordHash = await bcrypt.hash(body.newPassword, 10);
      await prisma.users.update({
        where: { id: user.id },
        data: { password_hash: newPasswordHash },
      });

      // Cambiar la contrasena cierra las demas sesiones, igual que al
      // resetearla. Si alguien entro con la contrasena vieja, cambiarla ahora
      // lo echa de verdad: sus refresh tokens dejan de servir.
      await prisma.sessions.updateMany({
        where: { user_id: user.id, revoked_at: null },
        data: { revoked_at: new Date() },
      });

      console.log(
        `✅ [CHANGE-PASSWORD] Contraseña cambiada localmente para usuario: ${user.id}. Sesiones revocadas.`,
      );
      return successResponse({ message: "Contraseña cambiada exitosamente" });
    }

    // Lógica para AWS Cognito en producción
    const cmd = new ChangePasswordCommand({
      AccessToken: event.headers.authorization?.replace("Bearer ", "") || "",
      PreviousPassword: body.currentPassword,
      ProposedPassword: body.newPassword,
    });
    await cognitoClient.send(cmd);

    console.log(
      `✅ [CHANGE-PASSWORD] Contraseña cambiada en Cognito para usuario: ${authResult.user.id}`,
    );
    return successResponse({ message: "Contraseña cambiada exitosamente" });
  } catch (error: any) {
    console.error(
      "❌ [CHANGE-PASSWORD] Error al cambiar contraseña:",
      error.message,
    );

    if (error.name === "NotAuthorizedException") {
      return errorResponse("La contraseña actual es incorrecta", 400);
    }

    if (error.name === "InvalidPasswordException") {
      return errorResponse(
        "La nueva contraseña no cumple con los requisitos de seguridad",
        400,
      );
    }

    return respuestaDeError(error, "Error al cambiar contraseña");
  }
}

export async function forgotPassword(
  event: APIGatewayProxyEventV2,
): Promise<APIGatewayProxyResult> {
  try {
    console.log("🔑 [FORGOT-PASSWORD] Procesando solicitud de recuperación");
    const body = parseBody(event.body, forgotPasswordSchema);

    if (!body.email || !body.email.includes("@")) {
      return errorResponse("Email inválido", 400);
    }

    const prisma = getPrismaClient();

    const user = await prisma.users.findFirst({
      where: { email: body.email.toLowerCase() },
    });

    const standardResponse = {
      success: true,
      message:
        "Si el email está registrado, recibirás un enlace de recuperación en los próximos minutos.",
    };

    if (!user) {
      console.log(
        `⚠️ [FORGOT-PASSWORD] Intento con email no registrado: ${body.email}`,
      );
      return errorResponse(
        "El correo ingresado no está registrado en nuestra plataforma. Por favor, verifica los datos e intenta nuevamente.",
        404,
      );
    }

    const thirtyMinutesAgo = new Date(Date.now() - 30 * 60 * 1000);
    const recentAttempts = await prisma.password_resets.count({
      where: {
        email: body.email.toLowerCase(),
        created_at: { gte: thirtyMinutesAgo },
      },
    });

    if (recentAttempts >= 5) {
      console.log(
        `⚠️ [FORGOT-PASSWORD] Límite de intentos excedido para: ${body.email}`,
      );
      return errorResponse(
        "Demasiados intentos. Por favor intenta en 30 minutos.",
        429,
      );
    }

    const resetToken = crypto.randomBytes(32).toString("hex");

    const hashedToken = crypto
      .createHash("sha256")
      .update(resetToken)
      .digest("hex");

    await prisma.password_resets.create({
      data: {
        id: randomUUID(),
        user_id: user.id,
        email: user.email.toLowerCase(),
        token: hashedToken,
        expires_at: new Date(Date.now() + 60 * 60 * 1000),
        used: false,
      },
    });

    let userName = "Usuario";
    if (user.role === enum_roles.patient) {
      const patient = await prisma.patients.findFirst({
        where: { user_id: user.id },
        select: { full_name: true },
      });
      if (patient?.full_name) userName = patient.full_name;
    } else if (user.role === enum_roles.provider) {
      const provider = await prisma.providers.findFirst({
        where: { user_id: user.id },
        select: { commercial_name: true },
      });
      if (provider?.commercial_name) userName = provider.commercial_name;
    }

    const { sendEmail } = await import("../shared/email-adapter");
    const { generatePasswordResetEmail } = await import("../shared/email");

    const emailHtml = generatePasswordResetEmail({
      userName,
      resetToken,
    });

    // Enviar email de forma asíncrona (no bloquear la respuesta)
    // El backend responde rápido al frontend, el email se envía en segundo plano
    console.log(
      `📧 [FORGOT-PASSWORD] Iniciando envío de email de recuperación a: ${user.email}`,
    );

    sendEmail({
      to: user.email,
      subject: "Recuperación de Contraseña - DOCALINK",
      html: emailHtml,
    })
      .then((emailSent) => {
        if (emailSent) {
          console.log(
            `✅ [FORGOT-PASSWORD] Email de recuperación enviado exitosamente a: ${user.email}`,
          );
        } else {
          console.error(
            `❌ [FORGOT-PASSWORD] FALLO: No se pudo enviar email a ${user.email}`,
          );
          console.error(
            `⚠️ [FORGOT-PASSWORD] IMPORTANTE: El usuario ${user.email} NO recibirá el email de recuperación`,
          );
          console.error(
            `💡 [FORGOT-PASSWORD] Revisa los logs anteriores de NODEMAILER para ver el error específico`,
          );
        }
      })
      .catch((error: any) => {
        console.error(
          `❌ [FORGOT-PASSWORD] ERROR al enviar email a ${user.email}:`,
          error.message,
        );
        console.error(
          `⚠️ [FORGOT-PASSWORD] IMPORTANTE: El usuario ${user.email} NO recibirá el email de recuperación`,
        );
        if (error.code) {
          console.error(`   Código de error: ${error.code}`);
        }
      });

    // Retornar respuesta inmediatamente (no esperar a que se envíe el email)
    // Esto evita que el frontend tenga timeout de 30 segundos
    return successResponse(standardResponse);
  } catch (error: any) {
    console.error("❌ [FORGOT-PASSWORD] Error:", error.message);
    if (!esErrorDeValidacion(error)) logger.error("Error in forgotPassword", error);
    return respuestaDeError(error, "Error al procesar solicitud. Por favor intenta nuevamente.");
  }
}

export async function resetPassword(
  event: APIGatewayProxyEventV2,
): Promise<APIGatewayProxyResult> {
  try {
    console.log("🔐 [RESET-PASSWORD] Procesando reseteo de contraseña");
    const body = parseBody(event.body, resetPasswordSchema);

    if (!body.token || !body.newPassword) {
      return errorResponse("Token y nueva contraseña son requeridos", 400);
    }

    if (body.newPassword.length < 8 || body.newPassword.length > 20) {
      return errorResponse(
        "La contraseña debe tener entre 8 y 20 caracteres",
        400,
      );
    }

    const prisma = getPrismaClient();

    const hashedToken = crypto
      .createHash("sha256")
      .update(body.token)
      .digest("hex");

    const resetRequest = await prisma.password_resets.findFirst({
      where: {
        token: hashedToken,
        used: false,
        expires_at: { gt: new Date() },
      },
    });

    if (!resetRequest) {
      console.log("⚠️ [RESET-PASSWORD] Token inválido o expirado");
      return errorResponse(
        "Token inválido o expirado. Por favor solicita un nuevo enlace de recuperación.",
        400,
      );
    }

    const user = await prisma.users.findUnique({
      where: { id: resetRequest.user_id },
    });

    if (!user) {
      console.log(
        "⚠️ [RESET-PASSWORD] Usuario no encontrado para token válido",
      );
      return notFoundResponse("Usuario no encontrado");
    }

    const hashedPassword = await bcrypt.hash(body.newPassword, 10);

    await prisma.users.update({
      where: { id: user.id },
      data: { password_hash: hashedPassword },
    });

    await prisma.password_resets.update({
      where: { id: resetRequest.id },
      data: {
        used: true,
        used_at: new Date(),
      },
    });

    await prisma.sessions.updateMany({
      where: { user_id: user.id },
      data: { revoked_at: new Date() },
    });

    console.log(
      `✅ [RESET-PASSWORD] Contraseña actualizada exitosamente para: ${user.email}`,
    );

    // Quien recupero su contrasena demostro que controla el correo, asi que no
    // tiene sentido dejarlo esperando el bloqueo por intentos fallidos: el caso
    // normal es bloquearse por haberla olvidado, recuperarla y querer entrar ya.
    const bloqueosBorrados = limpiarBloqueoPorCorreo(user.email);
    if (bloqueosBorrados > 0) {
      console.log(
        `🔓 [RESET-PASSWORD] Bloqueo por intentos fallidos liberado para ${user.email}`,
      );
    }

    // Enviar email de confirmación (asíncrono)
    try {
      const { sendEmail } = await import("../shared/email-adapter");
      const { generatePasswordUpdatedEmail } = await import("../shared/email");

      let userName = "Usuario";
      if (user.role === enum_roles.patient) {
        const patient = await prisma.patients.findFirst({
          where: { user_id: user.id },
          select: { full_name: true },
        });
        if (patient?.full_name) userName = patient.full_name;
      } else if (user.role === enum_roles.provider) {
        const provider = await prisma.providers.findFirst({
          where: { user_id: user.id },
          select: { commercial_name: true },
        });
        if (provider?.commercial_name) userName = provider.commercial_name;
      }

      const now = new Date();
      const date = now.toLocaleDateString('es-EC', { timeZone: ECUADOR_TZ, day: 'numeric', month: 'long', year: 'numeric' });
      const time = now.toLocaleTimeString('es-EC', { timeZone: ECUADOR_TZ, hour: '2-digit', minute: '2-digit', hour12: true });
      const device = getDeviceInfo(event);

      sendEmail({
        to: user.email,
        subject: "Tu contraseña ha sido actualizada - DOCALINK",
        html: generatePasswordUpdatedEmail({ 
          userName,
          date,
          time,
          device
        }),
      });
    } catch (emailError) {
      console.error("⚠️ [RESET-PASSWORD] No se pudo enviar el correo de confirmación:", emailError);
    }

    return successResponse({
      success: true,
      message:
        "Contraseña actualizada correctamente. Ya puedes iniciar sesión con tu nueva contraseña.",
    });
  } catch (error: any) {
    console.error("❌ [RESET-PASSWORD] Error:", error.message);
    if (!esErrorDeValidacion(error)) logger.error("Error in resetPassword", error);
    return respuestaDeError(error, "Error al restablecer contraseña. Por favor intenta nuevamente.");
  }
}

// Función para Soft Delete (Desactivar Cuenta)
export async function deactivateAccount(
  event: APIGatewayProxyEventV2,
): Promise<APIGatewayProxyResult> {
  try {
    console.log("🗑️ [DEACTIVATE-ACCOUNT] Procesando desactivación de cuenta");

    const authResult = await requireAuth(event);
    if ("statusCode" in authResult) return authResult;

    const prisma = getPrismaClient();
    const userId = authResult.user.id;

    await prisma.users.update({
      where: { id: userId },
      data: { is_active: false },
    });

    await prisma.sessions.updateMany({
      where: {
        user_id: userId,
        revoked_at: null,
      },
      data: { revoked_at: new Date() },
    });

    console.log(
      `✅ [DEACTIVATE-ACCOUNT] Cuenta desactivada exitosamente para usuario: ${userId}`,
    );

    return successResponse({
      success: true,
      message: "Tu cuenta ha sido eliminada exitosamente.",
    });
  } catch (error: any) {
    console.error(
      "❌ [DEACTIVATE-ACCOUNT] Error al desactivar cuenta:",
      error.message,
    );
    if (!esErrorDeValidacion(error)) logger.error("Error in deactivateAccount", error);
    return respuestaDeError(error, "Hubo un problema al intentar eliminar tu cuenta.");
  }
}

/**
 * POST /api/auth/social-login
 * Login/Registro con Apple (o cualquier proveedor social futuro)
 * Body: { provider: 'apple', identityToken, email?, fullName? }
 */
export async function socialLogin(
  event: APIGatewayProxyEventV2,
): Promise<APIGatewayProxyResult> {
  try {
    console.log("🌐 [SOCIAL-LOGIN] Procesando login social");
    const body = JSON.parse(event.body || "{}");
    const { provider, identityToken, email, fullName } = body;

    if (!provider || !identityToken) {
      return errorResponse("provider e identityToken son requeridos", 400);
    }

    let socialId: string;
    let socialEmail: string;
    let socialName: string = fullName || "Usuario";

    if (provider === "apple") {
      try {
        const tokenParts = identityToken.split(".");
        const decoded = Buffer.from(tokenParts[1], "base64url").toString("utf8");
        const applePayload = JSON.parse(decoded);
        socialId = applePayload.sub;
        socialEmail = email || applePayload.email || "";
        console.log(`✅ [SOCIAL-LOGIN] Token Apple decodificado. sub=${socialId}, email=${socialEmail || "(no enviado)"}`);
      } catch (err: any) {
        console.error("❌ [SOCIAL-LOGIN] Error decodificando token Apple:", err.message);
        return errorResponse("Token de Apple inválido", 400);
      }

    } else if (provider === "google") {
      try {
        // El token de iOS viene firmado con el iOS Client ID,
        // mientras que el de Android usa el Web Client ID.
        // Hay que aceptar AMBOS como audience válido.
        const validAudiences = [
          process.env.GOOGLE_CLIENT_ID,            // Web Client ID
          process.env.GOOGLE_IOS_CLIENT_ID,        // iOS Client ID
        ].filter(Boolean) as string[];

        const ticket = await googleClient.verifyIdToken({
          idToken: identityToken,
          audience: validAudiences,
        });
        const payload = ticket.getPayload();
        if (!payload) return errorResponse("Token de Google inválido", 400);

        socialId = payload.sub; // ID único de Google
        socialEmail = payload.email!;
        socialName = fullName || payload.name || "Usuario Google";
        console.log(`✅ [SOCIAL-LOGIN] Token de Google verificado para: ${socialEmail}`);
      } catch (err: any) {
        console.error("❌ [SOCIAL-LOGIN] Error verificando token Google:", err.message);
        return errorResponse("Fallo al verificar token de Google", 400);
      }
    } else {
      return errorResponse("Proveedor no soportado", 400);
    }


    const prisma = getPrismaClient();

    // Buscar usuario por su ID social correspondiente o email
    // Para Apple: en logins subsecuentes el email no viene, buscar solo por apple_id
    const whereConditions: any[] = [
      provider === "apple"
        ? { apple_id: socialId }
        : { google_id: socialId },
    ];

    // Solo agregar la búsqueda por email si tenemos un email válido
    if (socialEmail) {
      whereConditions.push({ email: socialEmail });
    }

    let user = await prisma.users.findFirst({
      where: { OR: whereConditions },
    });

    if (!user) {
      // No se puede crear un nuevo usuario sin email
      if (!socialEmail) {
        console.error(`❌ [SOCIAL-LOGIN] No se puede crear usuario ${provider} sin email`);
        return errorResponse(
          "No se pudo obtener el correo electrónico. Por favor intenta de nuevo.",
          400,
        );
      }

      // Crear nuevo usuario (Paciente por defecto)
      user = await prisma.users.create({
        data: {
          id: randomUUID(),
          email: socialEmail,
          password_hash: "",
          role: enum_roles.patient,
          is_active: true,
          [provider === "apple" ? "apple_id" : "google_id"]: socialId,
        },
      });

      await prisma.patients.create({
        data: {
          id: randomUUID(),
          user_id: user.id,
          full_name: socialName,
        },
      });
      console.log(
        `✅ [SOCIAL-LOGIN] Nuevo usuario ${provider} creado: ${user.id}`,
      );

      // Bienvenida al paciente que entra por primera vez con Google/Apple
      void sendPatientWelcomeEmail(user.email, socialName);

    } else {
      const updateData: any = {};
      if (provider === "apple" && !user.apple_id)
        updateData.apple_id = socialId;
      if (provider === "google" && !user.google_id)
        updateData.google_id = socialId;

      if (Object.keys(updateData).length > 0) {
        await prisma.users.update({
          where: { id: user.id },
          data: updateData,
        });
      }
      console.log(
        `✅ [SOCIAL-LOGIN] Usuario ${provider} existente: ${user.id}`,
      );
    }

    // Obtener datos del paciente para retornar nombre/apellido
    const patientData = await prisma.patients.findFirst({
      where: { user_id: user.id },
      select: { full_name: true, phone: true },
    });

    // Si el paciente existe pero no tiene nombre y ahora tenemos uno, actualizarlo
    if (patientData && !patientData.full_name && socialName && socialName !== "Usuario") {
      const patientRecord = await prisma.patients.findFirst({
        where: { user_id: user.id },
        select: { id: true },
      });
      if (patientRecord) {
        await prisma.patients.update({
          where: { id: patientRecord.id },
          data: { full_name: socialName },
        });
      }
    }

    const displayName = socialName !== "Usuario" ? socialName : (patientData?.full_name || "");
    const nameParts = displayName.trim().split(/\s+/);
    const firstName = nameParts[0] || "";
    const lastName = nameParts.slice(1).join(" ") || "";

    const tokens = emitirTokens({
      sub: user.id,
      email: user.email,
      role: user.role,
    });

    const expiresAt = new Date();
    expiresAt.setSeconds(expiresAt.getSeconds() + tokens.refreshExpiresIn);
    await prisma.sessions.create({
      data: {
        id: randomUUID(),
        user_id: user.id,
        token: hashToken(tokens.refreshToken),
        device_info: getDeviceInfo(event),
        expires_at: expiresAt,
      },
    });

    return successResponse({
      token: tokens.accessToken,
      accessToken: tokens.accessToken,
      refreshToken: tokens.refreshToken,
      expiresIn: tokens.expiresIn,
      refreshExpiresIn: tokens.refreshExpiresIn,
      user: {
        id: user.id,
        email: user.email,
        role: String(user.role).toLowerCase(),
        name: displayName,
        firstName,
        lastName,
        phone: patientData?.phone || null,
      },
    });
  } catch (error: any) {
    console.error("❌ [SOCIAL-LOGIN] Error:", error.message);
    return respuestaDeError(error, "Error en social login");
  }
}
