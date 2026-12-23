import { APIGatewayProxyEventV2, APIGatewayProxyResult } from 'aws-lambda';
import { randomUUID } from 'crypto';
import { enum_roles } from '../generated/prisma/client';
import { AuthContext, requireRole } from '../shared/auth';
import { logger } from '../shared/logger';
import { getPrismaClient } from '../shared/prisma';
import { errorResponse, internalErrorResponse, notFoundResponse, successResponse } from '../shared/response';
import { parseBody, updateDoctorProfileSchema } from '../shared/validators';
import { uploadImageToCloudinary, isBase64Image } from '../shared/cloudinary';
import { announceNewProviderIfBecameReady, isProviderReadyToAnnounce } from "../shared/new-provider-announcement";

// --- HELPER FUNCTIONS ---
function dayNumberToString(day: number): string {
  const days = ['Domingo', 'Lunes', 'Martes', 'Miércoles', 'Jueves', 'Viernes', 'Sábado'];
  return days[day] || 'Desconocido';
}

function getDayIdFromString(day: string): number {
  const map: Record<string, number> = { 
    sunday: 0, monday: 1, tuesday: 2, wednesday: 3, thursday: 4, friday: 5, saturday: 6,
    domingo: 0, lunes: 1, martes: 2, miercoles: 3, miércoles: 3, jueves: 4, viernes: 5, sabado: 6, sábado: 6
  };
  return map[day.toLowerCase()] ?? 1;
}

function parseBlockedHoursByDay(documents: unknown): Record<string, string[]> {
  if (!documents || typeof documents !== "object") return {};
  const blockedRaw = (documents as any).blockedHoursByDay;
  if (!blockedRaw || typeof blockedRaw !== "object") return {};

  const result: Record<string, string[]> = {};
  for (const [day, value] of Object.entries(blockedRaw)) {
    if (!Array.isArray(value)) continue;
    result[day] = value.filter((v) => typeof v === "string");
  }
  return result;
}

// --- GET PROFILE ---
export async function getProfile(event: APIGatewayProxyEventV2): Promise<APIGatewayProxyResult> {
  const authResult = await requireRole(event, [enum_roles.provider]);
  if ('statusCode' in authResult) return authResult;

  const authContext = authResult as AuthContext;
  const prisma = getPrismaClient();

  //  Buscamos el Provider con todas las relaciones
  const profile = await prisma.providers.findFirst({
    where: { user_id: authContext.user.id },
    include: {
      users: { select: { email: true, profile_picture_url: true } },
      provider_specialties: {
        include: {
          specialties: {
            select: {
              id: true,
              name: true,
              color_hex: true,
              description: true
            }
          }
        }
      },
      service_categories: true,
      provider_branches: {
        where: { is_main: true },
        take: 1,
        include: {
          provider_schedules: {
            orderBy: { day_of_week: 'asc' }
          }
        }
      },
    },
  });

  if (!profile) return notFoundResponse('Doctor profile not found');

  // Buscar cuenta bancaria del doctor (independiente o asociado a clínica)
  const bankAccountRecord = await prisma.doctor_bank_accounts.findUnique({
    where: { user_id: authContext.user.id },
  });

  const bankAccount = bankAccountRecord
    ? {
        bankName: bankAccountRecord.bank_name,
        accountNumber: bankAccountRecord.account_number,
        accountType: bankAccountRecord.account_type,
        accountHolder: bankAccountRecord.account_holder,
        identificationNumber: bankAccountRecord.identification_number || null,
      }
    : null;

  const mainBranch = profile.provider_branches[0] || null;
  const user = profile.users;
  const blockedHoursByDay = parseBlockedHoursByDay(profile.documents);
  
  // Mapear especialidades con sus tarifas
  const specialtiesWithFees = profile.provider_specialties.map(ps => ({
    id: ps.specialties.id,
    name: ps.specialties.name,
    color_hex: ps.specialties.color_hex,
    description: ps.specialties.description,
    fee: parseFloat(ps.fee.toString())
  }));
  
  const specialtyName = specialtiesWithFees.length > 0 
    ? specialtiesWithFees.map(s => s.name).join(', ') 
    : 'General';

  const formattedResponse = {
    id: profile.id,
    full_name: profile.commercial_name || user?.email,
    email: user?.email,
    profile_picture_url: user?.profile_picture_url || profile.logo_url,
    imageUrl: mainBranch?.image_url || profile.logo_url || null,
    preview_images: (mainBranch as any)?.preview_images || [],
    
    specialty: specialtyName,
    specialties_list: specialtiesWithFees.map(s => s.name),
    specialties: specialtiesWithFees, // Ahora incluye fee
    
    category: profile.service_categories?.name || 'Salud',
    years_of_experience: profile.years_of_experience ?? 0,
    consultation_fee: specialtiesWithFees.length > 0 ? specialtiesWithFees[0].fee : 0.00, // Usar tarifa de primera especialidad
    payment_methods: mainBranch?.payment_methods || [],
    description: profile.description || '',
    address: mainBranch?.address_text || '',
    phone: mainBranch?.phone_contact || '',
    whatsapp: mainBranch?.phone_contact || '',
    latitude: mainBranch?.latitude ? Number(mainBranch.latitude) : null,
    longitude: mainBranch?.longitude ? Number(mainBranch.longitude) : null,
    google_maps_url: mainBranch?.google_maps_url || null,
    status: profile.verification_status,
    is_published: mainBranch?.is_active ?? false,
    commission_percentage: profile.commission_percentage,
    bankAccount,
    medical_center: profile.medical_center || '',
    consultation_duration: profile.appointment_duration_minutes ?? 30,

    // Mapeo de horarios para el frontend - Estructura completa con todos los días
    schedules: (() => {
      const daysMap: Record<number, any> = {};
      const dayNames = ['sunday', 'monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday'];
      
      // Inicializar todos los días como deshabilitados
      for (let i = 0; i < 7; i++) {
        daysMap[i] = {
          day: dayNames[i],
          enabled: false,
          startTime: null,
          endTime: null,
          breakStart: null,
          breakEnd: null,
        };
      }
      
      // Llenar con los horarios existentes
      if (mainBranch?.provider_schedules) {
        for (const sch of mainBranch.provider_schedules) {
          const dayNum = sch.day_of_week ?? 0;
          if (dayNum >= 0 && dayNum <= 6) {
            const formatLocal = (t: Date | null | undefined) => {
              if (!t) return null;
              const d = new Date(t);
              return `${String(d.getUTCHours()).padStart(2, "0")}:${String(d.getUTCMinutes()).padStart(2, "0")}`;
            };
            const startTime = formatLocal(sch.start_time);
            const endTime = formatLocal(sch.end_time);
            const breakStart = formatLocal((sch as any).break_start);
            const breakEnd = formatLocal((sch as any).break_end);
            
            daysMap[dayNum] = {
              day: dayNames[dayNum],
              enabled: true,
              startTime: startTime,
              endTime: endTime,
              breakStart,
              breakEnd,
              blockedHours: blockedHoursByDay[dayNames[dayNum]] || [],
            };
          }
        }
      }
      
      // Convertir a array en orden: lunes a domingo
      return [
        daysMap[1], // monday
        daysMap[2], // tuesday
        daysMap[3], // wednesday
        daysMap[4], // thursday
        daysMap[5], // friday
        daysMap[6], // saturday
        daysMap[0], // sunday
      ];
    })()
  };

  return successResponse(formattedResponse);
}

// --- UPDATE PROFILE ---
export async function updateProfile(event: APIGatewayProxyEventV2): Promise<APIGatewayProxyResult> {
  const authResult = await requireRole(event, [enum_roles.provider]);
  if ('statusCode' in authResult) return authResult;

  try {
    const authContext = authResult as AuthContext;
    console.log('📤 [DOCTORS] PUT /api/doctors/profile - Body recibido:', event.body?.substring(0, 500));
    const body = parseBody(event.body || null, updateDoctorProfileSchema);
    console.log('✅ [DOCTORS] Body validado:', JSON.stringify(body, null, 2));
    const prisma = getPrismaClient();

    // Buscar asociación del médico con clínica (para cuenta bancaria)
    // Ya no es necesario — usamos user_id directamente
    let profile = await prisma.providers.findFirst({
      where: { user_id: authContext.user.id },
      include: { provider_branches: { where: { is_main: true } } }
    });

    if (!profile) return notFoundResponse('Doctor profile not found for updates');

    // --- SUBIR IMAGENES A CLOUDINARY (fuera de la transacción) ---
    // A. Imagen de sucursal/banner
    let uploadedImageUrl: string | undefined;
    if (body.imageUrl && isBase64Image(body.imageUrl)) {
      try {
        uploadedImageUrl = await uploadImageToCloudinary(body.imageUrl, 'providers/doctors');
        console.log('✅ [DOCTORS] Imagen subida a Cloudinary:', uploadedImageUrl);
      } catch (imgErr: any) {
        console.error('❌ [DOCTORS] Error subiendo imagen a Cloudinary:', imgErr.message);
        return errorResponse('Error al subir la imagen. Intenta de nuevo.', 500);
      }
    } else if (body.imageUrl && !isBase64Image(body.imageUrl) && !body.imageUrl.startsWith('blob:')) {
      // Ya es una URL válida (no base64, no blob), usarla directamente
      uploadedImageUrl = body.imageUrl;
    }

    // B. Avatar del doctor (profile_picture_url)
    let uploadedProfilePictureUrl: string | undefined;
    if (body.profile_picture_url && isBase64Image(body.profile_picture_url)) {
      try {
        uploadedProfilePictureUrl = await uploadImageToCloudinary(body.profile_picture_url, 'providers/doctors/avatars');
        console.log('✅ [DOCTORS] Avatar subido a Cloudinary:', uploadedProfilePictureUrl);
      } catch (imgErr: any) {
        console.error('❌ [DOCTORS] Error subiendo avatar a Cloudinary:', imgErr.message);
        return errorResponse('Error al subir la imagen de perfil. Intenta de nuevo.', 500);
      }
    } else if (body.profile_picture_url && !isBase64Image(body.profile_picture_url) && !body.profile_picture_url.startsWith('blob:')) {
      uploadedProfilePictureUrl = body.profile_picture_url;
    }

    // C. Imágenes de vista previa
    let uploadedPreviewImages: string[] | undefined;
    if (body.preview_images && body.preview_images.length > 0) {
      uploadedPreviewImages = [];
      for (const img of body.preview_images) {
        if (isBase64Image(img)) {
          try {
            const url = await uploadImageToCloudinary(img, 'providers/doctors/previews');
            uploadedPreviewImages.push(url);
          } catch (imgErr: any) {
            console.error('❌ [DOCTORS] Error subiendo imagen de galería a Cloudinary:', imgErr.message);
            return errorResponse('Error al subir imagen de galería. Intenta de nuevo.', 500);
          }
        } else if (!img.startsWith('blob:')) {
          uploadedPreviewImages.push(img);
        }
      }
    } else if (body.preview_images && body.preview_images.length === 0) {
      uploadedPreviewImages = [];
    }

    // --- TRANSACCIÓN UNIFICADA ---
    // Para anunciar el proveedor a los pacientes solo cuando configure sus horarios.
    const wasReadyToAnnounce = await isProviderReadyToAnnounce(profile.id);

    await prisma.$transaction(async (tx) => {
      
      // A. Actualizar Provider
      const providerUpdateData: any = {
        commercial_name: body.full_name,
        description: body.bio,
        years_of_experience: body.years_of_experience,
        medical_center: body.medicalCenter !== undefined ? body.medicalCenter : (body as any).medical_center,
        logo_url: uploadedProfilePictureUrl !== undefined ? uploadedProfilePictureUrl : undefined,
      };
      
      // Duracion de cita. Solo 30 o 60, que es lo que ofrece el panel; define
      // la separacion entre turnos en la agenda. Antes el valor llegaba y se
      // descartaba en silencio, asi que el selector no guardaba nada.
      if (body.consultationDuration !== undefined) {
        const duracion = Number(body.consultationDuration);
        if (duracion === 30 || duracion === 60) {
          providerUpdateData.appointment_duration_minutes = duracion;
        } else {
          console.warn(
            `[DOCTORS] Duracion de cita no permitida: ${body.consultationDuration}. Se ignora.`,
          );
        }
      }

      // Limpieza de undefined
      Object.keys(providerUpdateData).forEach(key => providerUpdateData[key] === undefined && delete providerUpdateData[key]);

      if (Object.keys(providerUpdateData).length > 0) {
        await tx.providers.update({
          where: { id: profile.id },
          data: providerUpdateData,
        });
      }

      // Actualizar profile_picture_url en users
      if (uploadedProfilePictureUrl !== undefined) {
        await tx.users.update({
          where: { id: authContext.user.id },
          data: { profile_picture_url: uploadedProfilePictureUrl },
        });
        console.log('✅ [DOCTORS] profile_picture_url guardado en users:', uploadedProfilePictureUrl);
      }

      // A2. Actualizar especialidades con tarifas (Garantizando que la tarifa siempre se guarde)
      if (body.specialties && Array.isArray(body.specialties) && body.specialties.length > 0) {
        // Eliminar especialidades existentes
        await tx.provider_specialties.deleteMany({
          where: { provider_id: profile.id }
        });

        // Agregar nuevas especialidades con tarifas
        for (const spec of body.specialties) {
          let specialty: any = null;

          if (typeof spec === 'string') {
            specialty = await tx.specialties.findFirst({
              where: { name: { equals: spec, mode: 'insensitive' } }
            });
            if (!specialty) {
              // Fallback a cualquier especialidad por defecto
              specialty = await tx.specialties.findFirst();
            }
          } else if (typeof spec === 'object' && spec !== null) {
            const specObj = spec as any;
            if (specObj.specialtyId) {
              specialty = { id: specObj.specialtyId };
            }
          }

          if (specialty) {
            await tx.provider_specialties.create({
              data: {
                provider_id: profile.id,
                specialty_id: specialty.id,
                fee: body.consultation_fee !== undefined ? body.consultation_fee : 0
              }
            });
          }
        }
      } else if (body.consultation_fee !== undefined) {
        // Si no vienen especialidades explícitas pero sí viene tarifa de consulta
        const existingSpecialties = await tx.provider_specialties.findMany({
          where: { provider_id: profile.id }
        });

        if (existingSpecialties.length > 0) {
          await tx.provider_specialties.updateMany({
            where: { provider_id: profile.id },
            data: { fee: body.consultation_fee }
          });
        } else {
          // Si no tiene especialidades creadas aún, vincular a la especialidad por defecto
          const defaultSpec = await tx.specialties.findFirst();
          if (defaultSpec) {
            await tx.provider_specialties.create({
              data: {
                provider_id: profile.id,
                specialty_id: defaultSpec.id,
                fee: body.consultation_fee
              }
            });
          }
        }
      }

      if (body.consultation_fee !== undefined) {
        const existingPrice = await tx.consultation_prices.findFirst({
          where: { provider_id: profile.id }
        });
        if (existingPrice) {
          await tx.consultation_prices.update({
            where: { id: existingPrice.id },
            data: { price: body.consultation_fee }
          });
        } else {
          const defaultSpec = await tx.specialties.findFirst();
          if (defaultSpec) {
            await tx.consultation_prices.create({
              data: {
                id: randomUUID(),
                provider_id: profile.id,
                specialty_id: defaultSpec.id,
                consultation_type: "Consulta General",
                price: body.consultation_fee,
                is_active: true
              }
            });
          }
        }
      }

      // B. Actualizar Sucursal Principal
      const mainBranch = profile?.provider_branches[0];
      if (mainBranch) {
        const branchData: any = {
            address_text: body.address,
            latitude: body.latitude !== undefined ? body.latitude : undefined,
            longitude: body.longitude !== undefined ? body.longitude : undefined,
            google_maps_url: body.google_maps_url !== undefined ? (body.google_maps_url === "" ? null : body.google_maps_url) : undefined,
            phone_contact: body.whatsapp || body.phone, 
            // Solo actualizar payment_methods si se envía con valores (evitar sobreescribir con array vacío)
            payment_methods: (body.payment_methods && body.payment_methods.length > 0) ? body.payment_methods : undefined,
            is_active: body.is_published,
            image_url: uploadedImageUrl, // Cloudinary URL
            preview_images: uploadedPreviewImages !== undefined ? uploadedPreviewImages : undefined,
        };
        
        Object.keys(branchData).forEach(key => branchData[key] === undefined && delete branchData[key]);

        if (Object.keys(branchData).length > 0) {
          console.log('💾 [DOCTORS] Actualizando branch con datos:', JSON.stringify(branchData, null, 2));
          await tx.provider_branches.update({
            where: { id: mainBranch.id },
            data: branchData
          });
          console.log('✅ [DOCTORS] Branch actualizado exitosamente');
        } else {
          console.log('⚠️ [DOCTORS] No hay datos para actualizar en branch');
        }

        // C. ACTUALIZAR HORARIOS (WORK SCHEDULE) 
        if (body.workSchedule && Array.isArray(body.workSchedule)) {
            await tx.provider_schedules.deleteMany({
                where: { branch_id: mainBranch.id }
            });

            for (const item of body.workSchedule) {
                if (item.enabled) {
                    const parseLocal = (tStr: string | null | undefined): Date | null => {
                      if (!tStr) return null;
                      const [h, m] = tStr.split(":").map(Number);
                      return new Date(Date.UTC(1970, 0, 1, h, m, 0, 0));
                    };
                    const startTime = parseLocal(item.startTime);
                    const endTime = parseLocal(item.endTime);
                    const breakStart = parseLocal(item.breakStart);
                    const breakEnd = parseLocal(item.breakEnd);

                    await tx.provider_schedules.create({
                        data: {
                            id: randomUUID(),
                            branch_id: mainBranch.id,
                            day_of_week: getDayIdFromString(item.day), 
                            start_time: startTime,
                            end_time: endTime,
                            break_start: breakStart,
                            break_end: breakEnd,
                        }
                    });
                }
            }

            // Guardar bloqueos recurrentes por día (UI "Bloquear horas específicas")
            const currentDocuments =
              profile.documents && typeof profile.documents === "object"
                ? (profile.documents as any)
                : {};
            const blockedHoursByDay: Record<string, string[]> = {};

            for (const item of body.workSchedule) {
              if (!item?.day) continue;
              const key = String(item.day).toLowerCase();
              blockedHoursByDay[key] = Array.isArray((item as any).blockedHours)
                ? (item as any).blockedHours.filter((h: unknown) => typeof h === "string")
                : [];
            }

            await tx.providers.update({
              where: { id: profile.id },
              data: {
                documents: {
                  ...currentDocuments,
                  blockedHoursByDay,
                },
              },
            });
        }
      }

      // D. Actualizar cuenta bancaria del doctor (si viene en el body)
      if (body.bankAccount !== undefined) {
        const existingAccount = await tx.doctor_bank_accounts.findUnique({
          where: { user_id: authContext.user.id },
        });

        if (body.bankAccount === null) {
          if (existingAccount) {
            await tx.doctor_bank_accounts.delete({
              where: { user_id: authContext.user.id },
            });
          }
        } else {
          const data = {
            bank_name: body.bankAccount.bankName,
            account_number: body.bankAccount.accountNumber,
            account_type: body.bankAccount.accountType,
            account_holder: body.bankAccount.accountHolder,
            identification_number: body.bankAccount.identificationNumber || null,
            updated_at: new Date(),
          };

          if (existingAccount) {
            await tx.doctor_bank_accounts.update({
              where: { user_id: authContext.user.id },
              data,
            });
          } else {
            await tx.doctor_bank_accounts.create({
              data: {
                id: randomUUID(),
                user_id: authContext.user.id,
                ...data,
              },
            });
          }
        }
      }
    });

    void announceNewProviderIfBecameReady(profile.id, wasReadyToAnnounce);

    // --- RECUPERAR PERFIL ACTUALIZADO COMPLETO ---
    const updatedProfile = await prisma.providers.findFirst({
      where: { id: profile.id },
      include: {
        users: { select: { email: true, profile_picture_url: true } },
        provider_specialties: {
          include: {
            specialties: {
              select: {
                id: true,
                name: true,
                color_hex: true,
                description: true
              }
            }
          }
        },
        service_categories: true,
        provider_branches: {
          where: { is_main: true },
          take: 1,
          include: { provider_schedules: { orderBy: { day_of_week: 'asc' } } }
        },
      },
    });

    const updatedMainBranch = updatedProfile?.provider_branches[0] || null;
    const updatedUser = updatedProfile?.users;
    const updatedBlockedHoursByDay = parseBlockedHoursByDay(updatedProfile?.documents);

    // Cuenta bancaria actualizada
    const updatedBankAccount = await prisma.doctor_bank_accounts.findUnique({
      where: { user_id: authContext.user.id },
    });

    const bankAccount = updatedBankAccount
      ? {
          bankName: updatedBankAccount.bank_name,
          accountNumber: updatedBankAccount.account_number,
          accountType: updatedBankAccount.account_type,
          accountHolder: updatedBankAccount.account_holder,
          identificationNumber: updatedBankAccount.identification_number || null,
        }
      : null;
    
    // Mapear especialidades con sus tarifas
    const updatedSpecialtiesWithFees = updatedProfile?.provider_specialties.map(ps => ({
      id: ps.specialties.id,
      name: ps.specialties.name,
      color_hex: ps.specialties.color_hex,
      description: ps.specialties.description,
      fee: parseFloat(ps.fee.toString())
    })) || [];
    
    const specialtyName = updatedSpecialtiesWithFees.length 
      ? updatedSpecialtiesWithFees.map(s => s.name).join(', ') 
      : 'General';

    const formattedResponse = {
      id: updatedProfile?.id,
      full_name: updatedProfile?.commercial_name || updatedUser?.email,
      email: updatedUser?.email, 
      profile_picture_url: updatedUser?.profile_picture_url || updatedProfile?.logo_url,
      imageUrl: updatedMainBranch?.image_url || updatedProfile?.logo_url || null,
      preview_images: (updatedMainBranch as any)?.preview_images || [],
      
      specialty: specialtyName,
      specialties_list: updatedSpecialtiesWithFees.map(s => s.name),
      specialties: updatedSpecialtiesWithFees, // Ahora incluye fee
      
      category: updatedProfile?.service_categories?.name || 'Salud',
      years_of_experience: updatedProfile?.years_of_experience ?? 0,
      consultation_fee: updatedSpecialtiesWithFees.length > 0 
          ? updatedSpecialtiesWithFees[0].fee 
          : 0.00,
      payment_methods: updatedMainBranch?.payment_methods || [],
      description: updatedProfile?.description || '',
      address: updatedMainBranch?.address_text || '',
      phone: updatedMainBranch?.phone_contact || '',
      whatsapp: updatedMainBranch?.phone_contact || '',
      latitude: updatedMainBranch?.latitude ? Number(updatedMainBranch.latitude) : null,
      longitude: updatedMainBranch?.longitude ? Number(updatedMainBranch.longitude) : null,
      google_maps_url: updatedMainBranch?.google_maps_url || null,
      status: updatedProfile?.verification_status,
      is_published: updatedMainBranch?.is_active ?? false,
      commission_percentage: updatedProfile?.commission_percentage,
      bankAccount,
      medical_center: updatedProfile?.medical_center || '',
      consultation_duration: updatedProfile?.appointment_duration_minutes ?? 30,

      schedules: (() => {
        const daysMap: Record<number, any> = {};
        const dayNames = ['sunday', 'monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday'];
        
        // Inicializar todos los días como deshabilitados
        for (let i = 0; i < 7; i++) {
          daysMap[i] = {
            day: dayNames[i],
            enabled: false,
            startTime: null,
            endTime: null,
            breakStart: null,
            breakEnd: null,
          };
        }
        
        // Llenar con los horarios existentes
        if (updatedMainBranch?.provider_schedules) {
          for (const sch of updatedMainBranch.provider_schedules) {
            const dayNum = sch.day_of_week ?? 0;
            if (dayNum >= 0 && dayNum <= 6) {
              const formatLocal = (t: Date | null | undefined) => {
                if (!t) return null;
                const d = new Date(t);
                return `${String(d.getUTCHours()).padStart(2, "0")}:${String(d.getUTCMinutes()).padStart(2, "0")}`;
              };
              const startTime = formatLocal(sch.start_time);
              const endTime = formatLocal(sch.end_time);
              const breakStart = formatLocal((sch as any).break_start);
              const breakEnd = formatLocal((sch as any).break_end);
              
              daysMap[dayNum] = {
                day: dayNames[dayNum],
                enabled: true,
                startTime: startTime,
                endTime: endTime,
                breakStart,
                breakEnd,
                blockedHours: updatedBlockedHoursByDay[dayNames[dayNum]] || [],
              };
            }
          }
        }
        
        // Convertir a array en orden: lunes a domingo
        return [
          daysMap[1], // monday
          daysMap[2], // tuesday
          daysMap[3], // wednesday
          daysMap[4], // thursday
          daysMap[5], // friday
          daysMap[6], // saturday
          daysMap[0], // sunday
        ];
      })()
    };

    return successResponse(formattedResponse);

  } catch (error: any) {
    logger.error('Error in updateProfile', error);
    console.error('❌ [DOCTORS] Error details:', {
      message: error.message,
      stack: error.stack,
      name: error.name,
    });
    if (error.message && error.message.includes('Validation error')) {
      return errorResponse(error.message, 400);
    }
    if (error.message) {
      return errorResponse(error.message, 500);
    }
    return internalErrorResponse('Failed to update profile');
  }
}