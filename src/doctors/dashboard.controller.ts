import { APIGatewayProxyEventV2, APIGatewayProxyResult } from 'aws-lambda';
import { randomUUID } from 'crypto';
import { enum_roles } from '../generated/prisma/client';
import { AuthContext, requireRole } from '../shared/auth';
import { getPrismaClient } from '../shared/prisma';
import { successResponse } from '../shared/response';
import { CHARGED_PAYMENT_STATUSES, DIRECT_PAYMENT_SOURCES } from '../shared/constants';

export async function getDashboard(event: APIGatewayProxyEventV2): Promise<APIGatewayProxyResult> {
  console.log('✅ [DOCTORS] GET /api/doctors/dashboard - Obteniendo dashboard');
  
  const authResult = await requireRole(event, [enum_roles.provider]);
  if ('statusCode' in authResult) return authResult;

  const authContext = authResult as AuthContext;
  const prisma = getPrismaClient();
  const userId = authContext.user.id;

  // 1. Verificar si el médico está asociado a una clínica
  // IMPORTANTE: Solo buscar médicos que YA aceptaron la invitación (is_invited: false)
  // y que estén activos (is_active: true) y tengan clínica asignada (clinic_id not null)
  let clinicDoctor = await prisma.clinic_doctors.findFirst({
    where: { 
      user_id: userId,
      is_active: true,
      is_invited: false,
      clinic_id: { not: null },
    },
    include: {
      clinics: {
        select: {
          id: true,
          name: true,
          logo_url: true,
          address: true,
          phone: true,
          whatsapp: true,
        },
      },
    },
  });

  // Determinar si el doctor está realmente asociado a una clínica
  // Solo si clinicDoctor existe, tiene clínica, y está activo
  let isClinicAssociated = clinicDoctor && 
                              clinicDoctor.clinic_id && 
                              clinicDoctor.clinics && 
                              clinicDoctor.is_active && 
                              !clinicDoctor.is_invited;

  // Log para debugging
  if (clinicDoctor) {
    console.log(`🔍 [DOCTORS DASHBOARD] Doctor tiene registro en clinic_doctors:`, {
      clinicId: clinicDoctor.clinic_id,
      isActive: clinicDoctor.is_active,
      isInvited: clinicDoctor.is_invited,
      hasClinic: !!clinicDoctor.clinics,
      isClinicAssociated,
    });
  } else {
    console.log(`🔍 [DOCTORS DASHBOARD] Doctor NO está asociado a ninguna clínica`);
  }

  // Si NO está asociado, verificar si hay invitaciones pendientes y asociar automáticamente
  if (!isClinicAssociated) {
    const user = await prisma.users.findFirst({
      where: { id: userId },
      select: { email: true },
    });

    if (user) {
      const pendingInvitation = await prisma.doctor_invitations.findFirst({
        where: {
          email: user.email,
          status: 'pending',
          expires_at: { gte: new Date() },
        },
        include: {
          clinics: {
            select: {
              id: true,
              name: true,
              logo_url: true,
              address: true,
              phone: true,
              whatsapp: true,
            },
          },
        },
      });

      // Si hay invitación pendiente, asociar automáticamente
      if (pendingInvitation && pendingInvitation.clinic_id) {
        const provider = await prisma.providers.findFirst({
          where: { user_id: userId },
        });

        if (provider) {
          // Verificar que no esté ya asociado
          const existingAssociation = await prisma.clinic_doctors.findFirst({
            where: {
              user_id: userId,
              clinic_id: pendingInvitation.clinic_id,
            },
          });

          if (!existingAssociation) {
            try {
              // Asociar automáticamente
              await prisma.clinic_doctors.create({
                data: {
                  id: randomUUID(),
                  clinic_id: pendingInvitation.clinic_id,
                  user_id: userId,
                  is_invited: false,
                  is_active: true,
                },
              });

              // Cleanup independent doctor schedules and consultation fees
              const branches = await prisma.provider_branches.findMany({
                where: { provider_id: provider.id },
                select: { id: true },
              });
              const branchIds = branches.map((b) => b.id);
              if (branchIds.length > 0) {
                await prisma.provider_schedules.deleteMany({
                  where: { branch_id: { in: branchIds } },
                });
              }
              await prisma.consultation_prices.deleteMany({
                where: { provider_id: provider.id },
              });

              // Marcar invitación como aceptada
              await prisma.doctor_invitations.update({
                where: { id: pendingInvitation.id },
                data: { status: 'accepted' },
              });

              console.log(`✅ [DOCTORS DASHBOARD] Invitación aceptada automáticamente para clínica ${pendingInvitation.clinic_id}`);

              // Re-buscar clinicDoctor después de asociar
              const updatedClinicDoctor = await prisma.clinic_doctors.findFirst({
                where: {
                  user_id: userId,
                  is_active: true,
                  is_invited: false,
                  clinic_id: { not: null },
                },
                include: {
                  clinics: {
                    select: {
                      id: true,
                      name: true,
                      logo_url: true,
                      address: true,
                      phone: true,
                      whatsapp: true,
                    },
                  },
                },
              });

              // Actualizar variables
              if (updatedClinicDoctor) {
                clinicDoctor = updatedClinicDoctor;
                isClinicAssociated = updatedClinicDoctor.clinic_id &&
                                    updatedClinicDoctor.clinics &&
                                    updatedClinicDoctor.is_active &&
                                    !updatedClinicDoctor.is_invited;
              }
            } catch (error: any) {
              console.error(`❌ [DOCTORS DASHBOARD] Error al asociar automáticamente:`, error.message);
              // Continuar sin bloquear el dashboard
            }
          }
        }
      }
    }
  }

  // 2. Buscar Provider
  const provider = await prisma.providers.findFirst({
    where: { user_id: userId },
    include: {
      provider_branches: {
        where: { is_main: true },
        take: 1,
        include: {
          provider_schedules: {
            orderBy: { day_of_week: "asc" },
          },
        },
      },
      users: {
        select: { email: true },
      },
      service_categories: { select: { id: true, name: true, slug: true } },
    },
  });

  if (!provider) {
    // Retornar estructura vacía si es nuevo
    // Solo incluir info de clínica si realmente está asociado
    return successResponse({
      totalAppointments: 0,
      pendingAppointments: 0,
      completedAppointments: 0,
      totalRevenue: 0,
      averageRating: 0,
      totalReviews: 0,
      upcomingAppointments: [],
      provider: null,
      clinic: isClinicAssociated && clinicDoctor?.clinics ? {
        id: clinicDoctor.clinics.id || null,
        name: clinicDoctor.clinics.name || null,
        logoUrl: clinicDoctor.clinics.logo_url || null,
        address: clinicDoctor.clinics.address || null, // ⭐ SIEMPRE presente (null si no existe)
        phone: clinicDoctor.clinics.phone || null,
        whatsapp: clinicDoctor.clinics.whatsapp || null,
      } : null,
    });
  }

  // 2. Obtener IDs para calcular revenue (suma de pagos)
  const providerAppointments = await prisma.appointments.findMany({
    where: { provider_id: provider.id },
    select: { id: true },
  });
  const appointmentIds = providerAppointments.map(a => a.id);

  // 3. Consultas Paralelas (Optimización)
  const [
    totalAppointments,
    pendingAppointments,
    completedAppointments,
    totalRevenue,
    averageRating,
    totalReviews,
  ] = await Promise.all([
    prisma.appointments.count({ where: { provider_id: provider.id } }),
    prisma.appointments.count({ where: { provider_id: provider.id, status: 'CONFIRMED' } }),
    prisma.appointments.count({ where: { provider_id: provider.id, status: 'COMPLETED' } }),
    // Suma contable de pagos cobrados (incluye PayPhone + admin)
    appointmentIds.length > 0
      ? prisma.payments.aggregate({
          where: {
            appointment_id: { in: appointmentIds },
            payment_source: { in: DIRECT_PAYMENT_SOURCES },
            OR: [
              { paid_at: { not: null } },
              { status: { in: CHARGED_PAYMENT_STATUSES } },
            ],
          },
          _sum: { provider_amount: true },
        })
      : Promise.resolve({ _sum: { provider_amount: 0 } }),
    // Rating promedio
    prisma.reviews.aggregate({
      where: { provider_branches: { provider_id: provider.id } },
      _avg: { rating: true },
    }),
    // Total Reviews
    prisma.reviews.count({ where: { provider_branches: { provider_id: provider.id } } }),
  ]);

  // 4. Próximas Citas (Top 5)
  const upcomingAppointments = await prisma.appointments.findMany({
    where: {
      provider_id: provider.id,
      status: 'CONFIRMED',
      scheduled_for: { gte: new Date() },
    },
    include: {
      patients: { select: { id: true, full_name: true, phone: true } },
      provider_branches: { select: { id: true, name: true } },
    },
    orderBy: { scheduled_for: 'asc' },
    take: 5,
  });

  // Construir objeto de cuenta bancaria del doctor (buscar por user_id directo)
  const bankAccountRecord = await prisma.doctor_bank_accounts.findUnique({
    where: { user_id: userId },
  });

  const doctorBankAccount = bankAccountRecord
    ? {
        bankName: bankAccountRecord.bank_name,
        accountNumber: bankAccountRecord.account_number,
        accountType: bankAccountRecord.account_type,
        accountHolder: bankAccountRecord.account_holder,
        identificationNumber: bankAccountRecord.identification_number || null,
      }
    : null;

  const mainBranch = provider.provider_branches[0] || null;
  const blockedHoursByDay =
    provider.documents && typeof provider.documents === "object"
      ? ((provider.documents as any).blockedHoursByDay as Record<string, string[]> | undefined)
      : undefined;

  const dayNames = ["sunday", "monday", "tuesday", "wednesday", "thursday", "friday", "saturday"];
  const schedules = (mainBranch?.provider_schedules || []).map((sch) => {
    const dayKey = dayNames[sch.day_of_week ?? 0] || "monday";
    const formatLocal = (t: Date | null | undefined) => {
      if (!t) return null;
      const d = new Date(t);
      return `${String(d.getUTCHours()).padStart(2, "0")}:${String(d.getUTCMinutes()).padStart(2, "0")}`;
    };
    const startTime = formatLocal(sch.start_time);
    const endTime = formatLocal(sch.end_time);
    const breakStart = formatLocal(sch.break_start);
    const breakEnd = formatLocal(sch.break_end);

    return {
      day_id: sch.day_of_week ?? 0,
      day: dayKey,
      enabled: Boolean(sch.is_active ?? true),
      startTime,
      endTime,
      breakStart,
      breakEnd,
      blockedHours:
        blockedHoursByDay && Array.isArray(blockedHoursByDay[dayKey])
          ? blockedHoursByDay[dayKey]
          : [],
    };
  });

  return successResponse({
    totalAppointments,
    pendingAppointments,
    completedAppointments,
    totalRevenue: Number(totalRevenue._sum?.provider_amount || 0),
    averageRating: Number(averageRating._avg?.rating || 0),
    totalReviews,
    upcomingAppointments: upcomingAppointments.map(apt => ({
      id: apt.id,
      scheduledFor: apt.scheduled_for,
      status: apt.status,
      reason: apt.reason,
      patient: apt.patients ? {
        id: apt.patients.id,
        fullName: apt.patients.full_name,
        phone: apt.patients.phone,
      } : null,
      branch: apt.provider_branches ? {
        id: apt.provider_branches.id,
        name: apt.provider_branches.name,
      } : null,
    })),
    provider: {
      id: provider.id,
      commercial_name: provider.commercial_name,
      description: provider.description,
      logoUrl: provider.logo_url,
      profile_picture_url: provider.logo_url || null,
      preview_images: provider.documents || [],
      email: provider.users?.email || null,
      consultation_fee: 0,
      years_of_experience: provider.years_of_experience ?? 0,
      profile_views: provider.profile_views || 0,
      contact_clicks: provider.contact_clicks || 0,
      // El panel la lee como `consultationDuration` para pintar el selector.
      consultationDuration: provider.appointment_duration_minutes ?? 30,
      specialty: null, // Placeholder
      category: provider.service_categories,
      address_text: mainBranch?.address_text || "",
      phone_contact: mainBranch?.phone_contact || "",
      google_maps_url: mainBranch?.google_maps_url || null,
      latitude: mainBranch?.latitude ?? null,
      longitude: mainBranch?.longitude ?? null,
      payment_methods: mainBranch?.payment_methods || [],
      schedules,
      branches: provider.provider_branches,
      bankAccount: doctorBankAccount,
    },
    // Solo devolver información de clínica si realmente está asociado
    clinic: isClinicAssociated && clinicDoctor?.clinics ? {
      id: clinicDoctor.clinics.id || null,
      name: clinicDoctor.clinics.name || null,
      logoUrl: clinicDoctor.clinics.logo_url || null,
      address: clinicDoctor.clinics.address || null, // ⭐ SIEMPRE presente (null si no existe)
      phone: clinicDoctor.clinics.phone || null,
      whatsapp: clinicDoctor.clinics.whatsapp || null,
    } : null,
  });
}