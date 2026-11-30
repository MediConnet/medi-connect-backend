import { z } from "zod";

import { enum_appt_status, enum_payment_method } from "../generated/prisma/client";
import {
  ACTIVE_PROVIDER_TYPES,
  BANK_ACCOUNT_TYPES,
  CLINIC_APPOINTMENT_STATUSES,
  CONSULTATION_TYPES,
  PAYMENT_METHODS,
  PHARMACY_ORDER_STATUSES,
  RECEPTION_STATUSES,
  REGISTRATION_ROLES,
  RETIRED_PROVIDER_TYPES,
} from "./constants";

const emptyStringToUndefined = (val: unknown) =>
  val === "" || val === null ? undefined : val;

// Convierte string a número para coordenadas (lat/lng vienen como string desde inputs)
const toCoordinate = (val: unknown) => {
  if (val === "" || val === undefined || val === null) return undefined;
  const num = Number(val);
  return isNaN(num) ? undefined : num;
};

const digitsOnlyOrUndefined = (val: unknown) => {
  if (val === "" || val === null || val === undefined) return undefined;
  if (typeof val !== "string") return val;
  const digits = val.replace(/\D/g, "");
  return digits.length === 0 ? undefined : digits;
};
/**
 * Tipo de servicio del registro de proveedores.
 *
 * Antes era `z.string().optional()`, texto libre: ocultar la opcion de clinica
 * en el panel web no impedia que un POST directo al endpoint con
 * `type: "clinica"` creara un proveedor de un modulo retirado. La app de
 * pacientes no envia este campo, asi que la lista blanca no la afecta.
 */
const tipoDeServicio = z
  .string()
  .optional()
  .superRefine((valor, ctx) => {
    if (valor === undefined || valor.trim() === "") return;
    const tipo = valor.trim().toLowerCase();

    if (RETIRED_PROVIDER_TYPES.includes(tipo)) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: "El registro de clínicas no está disponible por ahora.",
      });
      return;
    }
    if (!ACTIVE_PROVIDER_TYPES.includes(tipo)) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: `Tipo de servicio no válido: ${valor}`,
      });
    }
  });

// Auth validators
export const registerSchema = z.object({
  email: z.string().email(),
  password: z.string().min(8).max(20),

  // Datos del Representante / Persona
  firstName: z.string().optional(),
  lastName: z.string().optional(),
  name: z.string().optional(), // Fallback

  // Datos del Negocio
  serviceName: z.string().optional(),

  // Nuevo campo
  yearsOfExperience: z.union([z.string(), z.number()]).optional(),
  specialties: z.array(z.string()).optional(),

  phone: z.string().optional(),
  role: z.enum(REGISTRATION_ROLES).optional(),
  address: z.string().optional(),
  cityId: z.string().uuid().optional(),
  city: z.string().optional(),
  description: z.string().optional(),
  price: z.union([z.string(), z.number()]).optional(),
  chainId: z.string().optional(),
  type: tipoDeServicio,
  invitationToken: z.string().optional(), // Token de invitación de clínica
  medicalCenter: z.string().optional(),
});

export const loginSchema = z.object({
  email: z.string().email("Invalid email format"),
  password: z.string().min(1, "Password is required"),
  // Tipo de servicio opcional (doctor, pharmacy, laboratory, ambulance, supplies, clinic, etc.)
  type: z.string().optional(),
});

export const changePasswordSchema = z.object({
  currentPassword: z.string().min(1, "Current password is required"),
  newPassword: z.string().min(8, "New password must be at least 8 characters").max(20, "New password must not exceed 20 characters"),
});

export const forgotPasswordSchema = z.object({
  email: z.string().email("Invalid email format"),
});

export const resetPasswordSchema = z.object({
  token: z.string().min(1, "Reset token is required"),
  newPassword: z.string().min(8, "New password must be at least 8 characters").max(20, "New password must not exceed 20 characters"),
});

export const refreshTokenSchema = z.object({
  refreshToken: z.string().min(1, "Refresh token is required"),
});

// Doctor validators
const timeHHMMNullable = z
  .string()
  .regex(/^([0-1]?[0-9]|2[0-3]):[0-5][0-9]$/, "Time must be in HH:mm format")
  .nullable();

const scheduleItemSchema = z
  .object({
    day: z.string(),
    enabled: z.boolean(),
    startTime: timeHHMMNullable,
    endTime: timeHHMMNullable,

    // Break time (almuerzo) - enviar ambos o ninguno
    breakStart: timeHHMMNullable.optional(),
    breakEnd: timeHHMMNullable.optional(),
    blockedHours: z
      .array(
        z
          .string()
          .regex(/^([0-1]?[0-9]|2[0-3]):[0-5][0-9]$/, "Time must be in HH:mm format"),
      )
      .optional(),
  })
  .refine((v) => !v.enabled || (!!v.startTime && !!v.endTime), {
    message: "startTime y endTime son requeridos cuando enabled=true",
    path: ["startTime"],
  })
  .refine(
    (v) =>
      (v.breakStart == null && v.breakEnd == null) ||
      (v.breakStart != null && v.breakEnd != null),
    {
      message: "breakStart y breakEnd deben enviarse juntos o ambos null",
      path: ["breakStart"],
    },
  );

// --- Shared Bank Account Schemas ---
// Base schema used for clinic and doctor profile bank accounts
const bankAccountSchema = z.object({
  bankName: z.string().min(1, "Bank name is required"),
  accountNumber: z.coerce
    .string()
    .min(10, "Account number must be at least 10 digits"),
  accountType: z.enum(BANK_ACCOUNT_TYPES, {
    errorMap: () => ({ message: "Account type must be checking or savings" }),
  }),
  accountHolder: z.string().min(1, "Account holder is required"),
  identificationNumber: z.coerce
    .string()
    .min(10, "Identification number must be at least 10 digits")
    .max(13, "Identification number must be at most 13 digits")
    .optional()
    .nullable(),
  email: z.string().email("Invalid email format").optional().nullable(),
});

// Schema for doctor profile bank account (same shape as clinic)
export const doctorProfileBankAccountSchema = bankAccountSchema;

export const updateDoctorProfileSchema = z.object({
  licenseNumber: z.string().optional(),
  specialization: z.string().optional(),
  hospital: z.string().optional(),
  bio: z.string().optional(),
  full_name: z.string().min(3, "El nombre es muy corto").optional(),
  address: z.string().optional(),
  latitude: z.preprocess(toCoordinate, z.union([z.number().min(-90).max(90), z.null()]).optional()),
  longitude: z.preprocess(toCoordinate, z.union([z.number().min(-180).max(180), z.null()]).optional()),
  google_maps_url: z.preprocess(
    (val) => (val === "" || val === undefined ? undefined : val),
    z.union([
      z.string().url("Google Maps URL must be a valid URL"),
      z.null(),
    ]).optional(),
  ),
  phone: z.string().optional(),
  whatsapp: z.string().optional(),
  years_of_experience: z.number().int().min(0).optional(),
  consultation_fee: z.number().min(0).optional(),
  specialties: z.array(z.string()).optional(),
  payment_methods: z.array(z.string()).optional(), // Array de strings
  is_published: z.boolean().optional(),
  imageUrl: z.string().optional().nullable(), // base64 o URL — se sube a Cloudinary
  profile_picture_url: z.string().optional().nullable(), // base64 o URL — avatar del doctor
  preview_images: z.array(z.string()).optional(), // Array de base64 o URLs — galería de imágenes
  workSchedule: z.array(scheduleItemSchema).optional(),
  // Minutos entre turnos en la agenda. El panel solo ofrece 30 o 60; el
  // controlador descarta cualquier otro valor.
  consultationDuration: z.union([z.literal(30), z.literal(60)]).optional(),
  bankAccount: doctorProfileBankAccountSchema.optional().nullable(),
  medicalCenter: z.string().optional(),
});

export const createDiagnosisSchema = z.object({
  diagnosis: z
    .string()
    .min(3, "El diagnóstico es obligatorio (Ej: Faringitis)"),
  treatment: z.string().min(3, "El tratamiento es obligatorio"),
  indications: z.string().min(3, "Las indicaciones son obligatorias"),
  observations: z.string().optional(), // Opcional
});

// --- Validador para actualizar estado de cita ---
export const updateAppointmentStatusSchema = z.object({
  status: z.enum(["CONFIRMED", "CANCELLED", "COMPLETED", "PENDING_CONFIRMATION", "NO_SHOW"], {
    errorMap: () => ({
      message:
        "Estado inválido. Valores permitidos: CONFIRMED, CANCELLED, COMPLETED, PENDING_CONFIRMATION, NO_SHOW",
    }),
  }),
});

// Doctor Bank Account validators
export const doctorBankAccountSchema = z.object({
  bankName: z.string().min(1, "Bank name is required"),
  accountNumber: z
    .string()
    .min(10, "Account number must be at least 10 digits")
    .regex(/^\d+$/, "Account number must contain only digits"),
  accountType: z.enum(BANK_ACCOUNT_TYPES, {
    errorMap: () => ({ message: "Account type must be checking or savings" }),
  }),
  accountHolder: z.string().min(1, "Account holder is required"),
  identificationNumber: z
    .string()
    .min(10, "Identification number must be at least 10 digits")
    .max(13, "Identification number must be at most 13 digits")
    .regex(/^\d+$/, "Identification number must contain only digits")
    .optional(),
  email: z.string().email("Invalid email format").optional().nullable(),
});

// Admin validators
export const approveRequestSchema = z.object({
  notes: z.string().optional(),
});

export const rejectRequestSchema = z.object({
  notes: z.string().optional(),
  reason: z.string().optional(),
});

// Patient validators
export const updatePatientProfileSchema = z.object({
  first_name: z.string().min(1, "First name cannot be empty").optional(),
  last_name: z.string().optional(),
  firstName: z.string().min(1, "First name cannot be empty").optional(),
  lastName: z.string().optional(),
  email: z.string().email("Invalid email format").optional(),

  full_name: z.string().min(1, "Full name is required").optional(),
  phone: z.string().optional(),
  identification: z.string().optional(),
  birth_date: z
    .string()
    .regex(/^\d{4}-\d{2}-\d{2}$/, "Birth date must be in YYYY-MM-DD format")
    .optional(),
  address: z.string().optional(),
  profile_picture_url: z
    .string()
    .url("Profile picture URL must be a valid URL")
    .optional()
    .or(z.literal("")),
});
// Generic body parser helper
/**
 * Error de datos mal formados enviados por el cliente.
 *
 * Antes parseBody lanzaba un Error pelado, indistinguible de un fallo del
 * servidor: los controladores lo recogian en su catch y respondian 500. Para el
 * usuario eso era "Error al procesar solicitud" ante un correo mal escrito, en
 * lugar de decirle que revise el correo.
 *
 * Al ser una clase propia, un catch puede distinguirlo y responder 400.
 */
export class ValidationError extends Error {
  public readonly detalles: unknown;

  constructor(message: string, detalles?: unknown) {
    super(message);
    this.name = 'ValidationError';
    this.detalles = detalles;
  }
}

/** true si el error viene de datos mal formados del cliente, no del servidor. */
export function esErrorDeValidacion(error: unknown): boolean {
  if (error instanceof ValidationError) return true;
  // Mensajes que parseBody lanza antes de llegar al esquema.
  const msg = error instanceof Error ? error.message : '';
  return (
    msg === 'Request body is required' ||
    msg === 'Invalid JSON in request body' ||
    msg.startsWith('Validation error:')
  );
}

export function parseBody<T extends z.ZodTypeAny>(
  body: string | null | undefined,
  schema: T,
): z.infer<T> {
  if (!body) {
    throw new Error("Request body is required");
  }

  let parsed: any;
  try {
    parsed = JSON.parse(body);
  } catch {
    throw new Error("Invalid JSON in request body");
  }

  try {
    return schema.parse(parsed) as z.infer<T>;
  } catch (error) {
    if (error instanceof z.ZodError) {
      const formatted = error.errors
        .map((e) => {
          const path = e.path?.length ? e.path.join(".") : "(root)";
          return `${path}: ${e.message}`;
        })
        .join(", ");
      throw new ValidationError(`Validation error: ${formatted}`, error.errors);
    }
    throw error;
  }
}

// Pharmacy validators
const pharmacyScheduleItemSchema = z.object({
  day: z.string(),
  enabled: z.boolean(),
  startTime: z.string(),
  endTime: z.string(),
});

export const updatePharmacyProfileSchema = z.object({
  full_name: z.string().min(3, "El nombre es muy corto").optional(),
  bio: z.string().optional(),
  description: z.string().optional(),
  address: z.string().optional(),
  latitude: z.preprocess(toCoordinate, z.union([z.number().min(-90).max(90), z.null()]).optional()),
  longitude: z.preprocess(toCoordinate, z.union([z.number().min(-180).max(180), z.null()]).optional()),
  google_maps_url: z.preprocess(
    (val) => (val === "" || val === undefined ? undefined : val),
    z.union([
      z.string().url("Google Maps URL must be a valid URL"),
      z.null(),
    ]).optional(),
  ),
  phone: z.string().optional(),
  whatsapp: z.string().optional(),
  is_published: z.boolean().optional(),
  has_delivery: z.boolean().optional(),
  is_24h: z.boolean().optional(),
  imageUrl: z.string().optional().nullable(), // base64 o URL — se sube a Cloudinary
  profile_picture_url: z.string().optional().nullable(), // base64 o URL — avatar del usuario
  preview_images: z.array(z.string()).optional(), // Array de base64 o URLs — galería
  workSchedule: z.array(pharmacyScheduleItemSchema).optional(),
});

// Laboratory profile (same shape as pharmacy for branch + schedule; no chain)
export const updateLaboratoryProfileSchema = z.object({
  full_name: z.string().min(2, "El nombre es muy corto").optional(),
  description: z.string().optional(),
  address: z.string().optional(),
  latitude: z.preprocess(toCoordinate, z.union([z.number().min(-90).max(90), z.null()]).optional()),
  longitude: z.preprocess(toCoordinate, z.union([z.number().min(-180).max(180), z.null()]).optional()),
  google_maps_url: z.preprocess(
    (val) => (val === "" || val === undefined ? undefined : val),
    z.union([z.string().url(), z.null()]).optional(),
  ),
  phone: z.string().optional(),
  whatsapp: z.string().optional(),
  logo_url: z.preprocess(
    (val) => (val === null || val === "" ? undefined : val),
    z.union([z.string().url(), z.string().startsWith("data:image/"), z.literal("")]).optional(),
  ),
  imageUrl: z.string().optional().nullable(), // alias de logo_url — se sube a Cloudinary
  profile_picture_url: z.string().optional().nullable(), // base64 o URL — avatar del usuario
  preview_images: z.array(z.string()).optional(), // Array de base64 o URLs — galería
  is_published: z.boolean().optional(),
  workSchedule: z.array(pharmacyScheduleItemSchema).optional(),
});

// Laboratory exam (provider_catalog item)
export const createLaboratoryExamSchema = z.object({
  name: z.string().min(1, "El nombre del examen es requerido"),
  description: z.string().optional(),
  preparation: z.string().optional(), // stored in description or separate; we'll append to description
  price: z.number().min(0, "El precio debe ser >= 0").optional().default(0),
  is_available: z.boolean().optional().default(true),
});
export const updateLaboratoryExamSchema = z.object({
  name: z.string().min(1).optional(),
  description: z.string().optional(),
  preparation: z.string().optional(),
  price: z.number().min(0).optional(),
  is_available: z.boolean().optional(),
});

export const createProductSchema = z.object({
  name: z.string().min(1, "Product name is required"),
  description: z.string().optional(),
  price: z.number().min(0, "Price must be positive"),
  is_available: z.boolean().optional().default(true),
  image_url: z
    .string()
    .url("Image URL must be a valid URL")
    .optional()
    .or(z.literal("")),
  type: z.string().optional().default("product"),
});

export const updateProductSchema = z.object({
  name: z.string().min(1, "Product name is required").optional(),
  description: z.string().optional(),
  price: z.number().min(0, "Price must be positive").optional(),
  is_available: z.boolean().optional(),
  image_url: z
    .string()
    .url("Image URL must be a valid URL")
    .optional()
    .or(z.literal("")),
});

export const updateOrderStatusSchema = z.object({
  status: z.enum(PHARMACY_ORDER_STATUSES, {
    errorMap: () => ({
      message:
        "Status must be one of: pending, confirmed, preparing, ready, delivered, cancelled",
    }),
  }),
});

// Clinic validators
const dayScheduleSchema = z.object({
  enabled: z.boolean(),
  startTime: z
    .string()
    .regex(
      /^([0-1]?[0-9]|2[0-3]):[0-5][0-9]$/,
      "Start time must be in HH:mm format",
    ),
  endTime: z
    .string()
    .regex(
      /^([0-1]?[0-9]|2[0-3]):[0-5][0-9]$/,
      "End time must be in HH:mm format",
    ),
  breakStart: z
    .string()
    .regex(
      /^([0-1]?[0-9]|2[0-3]):[0-5][0-9]$/,
      "Break start time must be in HH:mm format",
    )
    .nullable()
    .optional(),
  breakEnd: z
    .string()
    .regex(
      /^([0-1]?[0-9]|2[0-3]):[0-5][0-9]$/,
      "Break end time must be in HH:mm format",
    )
    .nullable()
    .optional(),
});

export const clinicScheduleSchema = z.object({
  monday: dayScheduleSchema,
  tuesday: dayScheduleSchema,
  wednesday: dayScheduleSchema,
  thursday: dayScheduleSchema,
  friday: dayScheduleSchema,
  saturday: dayScheduleSchema,
  sunday: dayScheduleSchema,
});

// Schema para precios por especialidad
const consultationPriceSchema = z.object({
  specialty: z.string().min(1, "Specialty is required"),
  price: z.coerce.number().min(0, "Price must be >= 0"),
  isActive: z.coerce.boolean(),
});

export const updateClinicProfileSchema = z.object({
  name: z
    .preprocess(
      emptyStringToUndefined,
      z.string().min(3, "Name must be at least 3 characters").optional(),
    )
    .optional(),
  // Aceptar null (no enviar / sin cambios), string vacío (limpiar), URL o data:image (cuando se sube base64 desde frontend)
  logoUrl: z.preprocess(
    (val) => (val === null ? undefined : val),
    z
      .union([
        z.literal(""),
        z.string().url("Logo URL must be a valid URL"),
        z
          .string()
          .startsWith(
            "data:image/",
            "Logo must be a valid URL or base64 image",
          ),
      ])
      .optional(),
  ),
  specialties: z
    .preprocess(
      (val) => {
        if (val === null || val === undefined) return undefined;
        if (Array.isArray(val) && val.length === 0) return undefined;
        return val;
      },
      z
        .array(
          z.union([
            z.string(),
            z.object({
              name: z.string().optional(),
              id: z.string().optional(),
            }),
          ]),
        )
        .min(1, "At least one specialty is required")
        .optional()
        .transform((arr) =>
          arr
            ? (arr as any[])
                .map((x) => (typeof x === "string" ? x : x?.name || x?.id))
                .filter(Boolean)
            : undefined,
        ),
    )
    .optional(),
  address: z
    .preprocess(
      emptyStringToUndefined,
      z.string().min(5, "Address must be at least 5 characters").optional(),
    )
    .optional(),
  phone: z
    .preprocess(
      digitsOnlyOrUndefined,
      z
        .string()
        .regex(/^\d{9,10}$/, "Phone must be 9-10 digits")
        .optional(),
    )
    .optional(),
  whatsapp: z
    .preprocess(
      digitsOnlyOrUndefined,
      z
        .string()
        .regex(/^\d{9,10}$/, "WhatsApp must be 9-10 digits")
        .optional(),
    )
    .optional(),
  description: z
    .preprocess(
      emptyStringToUndefined,
      z
        .string()
        .min(10, "Description must be at least 10 characters")
        .optional(),
    )
    .optional(),
  generalSchedule: clinicScheduleSchema.optional(),
  isActive: z.coerce.boolean().optional(),
  latitude: z
    .preprocess(
      (val) => (val === "" || val === undefined ? undefined : val),
      z
        .union([
          z.null(),
          z.coerce
            .number()
            .min(-90, "Latitude must be between -90 and 90")
            .max(90, "Latitude must be between -90 and 90"),
        ])
        .optional(),
    )
    .optional(),
  longitude: z
    .preprocess(
      (val) => (val === "" || val === undefined ? undefined : val),
      z
        .union([
          z.null(),
          z.coerce
            .number()
            .min(-180, "Longitude must be between -180 and 180")
            .max(180, "Longitude must be between -180 and 180"),
        ])
        .optional(),
    )
    .optional(),
  google_maps_url: z
    .preprocess(
      (val) => (val === "" || val === undefined ? undefined : val),
      z
        .union([
          z.string().url("Google Maps URL must be a valid URL").max(500, "URL too long (max 500 chars)"),
          z.null(),
        ])
        .optional(),
    )
    .optional(),
  consultationPrices: z
    .preprocess(
      (val) => (val === null ? undefined : val),
      z.array(consultationPriceSchema).optional(),
    )
    .optional(),
  bankAccount: bankAccountSchema.optional().nullable(),
});

export const inviteDoctorSchema = z.object({
  email: z.string().email("Invalid email format"),
  // ❌ name y specialty ya no se envían en la invitación - se completan al aceptar
});

export const acceptInvitationSchema = z.object({
  name: z.string().min(3, "Name must be at least 3 characters"),
  specialty: z.string().min(1, "Specialty is required"),
  password: z
    .string()
    .min(8, "Password must be at least 8 characters")
    .max(20, "Password must not exceed 20 characters")
    .optional(), // Opcional para usuarios ya registrados
  phone: z
    .string()
    .regex(/^\d{10}$/, "Phone must be exactly 10 digits")
    .optional(),
  whatsapp: z
    .string()
    .regex(/^\d{10}$/, "WhatsApp must be exactly 10 digits")
    .optional(),
});

export const updateDoctorStatusSchema = z.object({
  isActive: z.boolean(),
});

export const updateDoctorOfficeSchema = z.object({
  officeNumber: z.string().optional(),
});

export const updateAppointmentStatusClinicSchema = z.object({
  status: z.enum(CLINIC_APPOINTMENT_STATUSES, {
    errorMap: () => ({
      message:
        "Status must be one of: scheduled, confirmed, attended, cancelled, no_show, pending_confirmation",
    }),
  }),
});

export const updateReceptionStatusSchema = z.object({
  receptionStatus: z.enum(RECEPTION_STATUSES, {
    errorMap: () => ({
      message:
        "Reception status must be one of: arrived, not_arrived, attended",
    }),
  }),
  receptionNotes: z.string().optional(),
});

export const updateDoctorScheduleSchema = z.object({
  schedule: clinicScheduleSchema,
});

// Clinic Associated Doctor validators
export const updateClinicProfileDoctorSchema = z.object({
  specialty: z.string().optional(),
  experience: z.number().int().min(0).max(50).optional(), // Años de experiencia (0-50)
  bio: z.string().max(2000, "Bio must be less than 2000 characters").optional(),
  education: z.array(z.string()).optional(), // Array de estudios
  certifications: z.array(z.string()).optional(), // Array de certificaciones
  officeNumber: z.string().optional(),
  phone: z
    .string()
    .regex(/^\d{10}$/, "Phone must be exactly 10 digits")
    .optional(),
  whatsapp: z
    .string()
    .regex(/^\d{10}$/, "WhatsApp must be exactly 10 digits")
    .optional(),
  profileImageUrl: z
    .string()
    .url("Profile image URL must be a valid URL")
    .optional()
    .or(z.literal("")),
});

// Schema para clínica enviando mensaje a médico (requiere doctorId)
export const createReceptionMessageSchema = z.object({
  doctorId: z.string().uuid("Invalid doctor ID format"), // ⭐ Requerido para clínica
  message: z
    .string()
    .min(1, "Message is required")
    .max(1000, "Message too long"),
});

// Schema para médico enviando mensaje (solo message, doctorId se obtiene del contexto)
export const createReceptionMessageDoctorSchema = z.object({
  message: z
    .string()
    .min(1, "Message is required")
    .max(1000, "Message too long"),
});

export const markReceptionMessagesReadSchema = z.object({
  messageIds: z
    .array(z.string().uuid("Invalid message ID format"))
    .min(1, "At least one message ID is required"),
});

// ⭐ Pharmacy Chains Validators
export const createPharmacyChainSchema = z.object({
  name: z.string().min(1, "Name is required").max(255, "Name too long"),
  logoUrl: z
    .string()
    .url("Logo URL must be a valid URL")
    .or(
      z
        .string()
        .startsWith("data:image/", "Logo must be a valid URL or base64 image"),
    )
    .optional()
    .nullable(),
  description: z
    .string()
    .max(2000, "Description too long")
    .optional()
    .nullable(),
  isActive: z.boolean().optional().default(true),
});

export const updatePharmacyChainSchema = z.object({
  name: z
    .string()
    .min(1, "Name is required")
    .max(255, "Name too long")
    .optional(),
  logoUrl: z
    .string()
    .url("Logo URL must be a valid URL")
    .or(
      z
        .string()
        .startsWith("data:image/", "Logo must be a valid URL or base64 image"),
    )
    .optional()
    .nullable(),
  description: z
    .string()
    .max(2000, "Description too long")
    .optional()
    .nullable(),
  isActive: z.boolean().optional(),
});

export const requestDateBlockSchema = z.object({
  date: z.string().datetime("Invalid date format"),
  reason: z.string().optional(),
});

// Review validators
export const createReviewSchema = z.object({
  branch_id: z.string().min(1, "Branch ID is required"),
  rating: z
    .number()
    .int()
    .min(1, "Rating must be at least 1")
    .max(5, "Rating must be at most 5"),
  comment: z.string().optional().nullable(),
  appointment_id: z
    .string()
    .uuid("Appointment ID must be a valid UUID")
    .optional()
    .nullable(),
});

export const createProviderReviewSchema = z.object({
  rating: z
    .number()
    .int()
    .min(1, "Rating must be at least 1")
    .max(5, "Rating must be at most 5"),
  comment: z.string().optional().nullable(),
  appointment_id: z
    .string()
    .uuid("Appointment ID must be a valid UUID")
    .optional()
    .nullable(),
});

// Appointment validators
export const createAppointmentSchema = z.object({
  doctorId: z.string().uuid("Doctor ID must be a valid UUID"),
  specialtyId: z.string().uuid("Specialty ID must be a valid UUID").optional().nullable(),
  clinicId: z.string().uuid("Clinic ID must be a valid UUID").optional().nullable(),
  fullName: z.string().min(2, "Full name is too short").optional(),
  phone: z.string().optional(),
  identificacion: z.string().optional(),
  notes: z.string().optional(),
  date: z
    .string()
    .regex(/^\d{4}-\d{2}-\d{2}$/, "Date must be in YYYY-MM-DD format"),
  time: z
    .string()
    .regex(/^([0-1]?[0-9]|2[0-3]):[0-5][0-9]$/, "Time must be in HH:MM format"),
  type: z
    .enum(CONSULTATION_TYPES, {
      errorMap: () => ({
        message: 'Type must be either "presencial" or "virtual"',
      }),
    })
    .optional()
    .default("presencial"),
  reason: z.string().min(1, "Reason is required"),
  paymentMethod: z
    .enum([PAYMENT_METHODS.CASH, PAYMENT_METHODS.CARD, PAYMENT_METHODS.TRANSFER], {
      errorMap: () => ({
        message: "Payment method must be CASH, CARD, or TRANSFER",
      }),
    })
    .optional()
    .default("CASH"),
  consultationPriceId: z
    .string()
    .uuid("Consultation price ID must be a valid UUID")
    .optional()
    .nullable(),
  // Sin `price`: el importe de la cita lo calcula el backend a partir del
  // servicio elegido. Aceptarlo del cliente permitia que un paciente fijara
  // su propio precio y pagara lo que quisiera.
  discount: z.union([z.number(), z.string()]).optional(),
});

// Helper para extraer ID de la URL
export function extractIdFromPath(
  path: string,
  prefix: string,
  suffix: string = "",
): string {
  const start = prefix.length;
  const end = suffix ? path.indexOf(suffix) : path.length;
  if (end === -1 || start >= end) {
    throw new Error("Invalid path format");
  }
  return path.substring(start, end);
}

/**
 * Valida que un tiempo esté en intervalos de 30 minutos (:00 o :30)
 * @param time - Tiempo en formato HH:mm
 * @returns true si es válido, false si no
 */
export function isValid30MinuteInterval(
  time: string | null | undefined,
): boolean {
  if (!time) return true; // null/undefined son válidos (campos opcionales)

  const timeRegex = /^([0-1]?[0-9]|2[0-3]):([0-5][0-9])$/;
  const match = time.match(timeRegex);

  if (!match) return false; // Formato inválido

  const minutes = parseInt(match[2], 10);
  return minutes === 0 || minutes === 30;
}

/**
 * Valida que todos los tiempos en un objeto estén en intervalos de 30 minutos
 * @param times - Objeto con propiedades de tiempo
 * @returns Error message si hay tiempos inválidos, null si todo está bien
 */
export function validate30MinuteIntervals(
  times: Record<string, string | null | undefined>,
): string | null {
  const invalidTimes: string[] = [];

  for (const [key, value] of Object.entries(times)) {
    if (value && !isValid30MinuteInterval(value)) {
      invalidTimes.push(key);
    }
  }

  if (invalidTimes.length > 0) {
    return `Los siguientes horarios deben estar en intervalos de 30 minutos (:00 o :30): ${invalidTimes.join(", ")}`;
  }

  return null;
}
