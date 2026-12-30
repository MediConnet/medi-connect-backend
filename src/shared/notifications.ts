import { getPrismaClient } from './prisma';
import { randomUUID } from 'crypto';
import { logger } from './logger';
import { sendEmail, generateDoctorNewAppointmentEmail, generateClinicNewAppointmentEmail, generatePatientNewAppointmentEmail, generatePatientReminderEmail, generateDoctorCancellationEmail, generatePatientCancellationEmail } from './email';
import { emitToClinic } from './realtime';
import { patientNotificationService } from './patient-notification.service';
import { ecuadorDateParts, ecuadorDayRangeUtc } from './ecuador-time';

export interface AppointmentNotificationData {
  appointment_id: string;
  doctor_id?: string;
  doctor_name?: string;
  doctor_specialty?: string;
  patient_id?: string;
  patient_name?: string;
  date: string;
  time: string;
  reason?: string;
  is_aesthetic?: boolean;
}

/**
 * Envía notificación a la clínica (guarda en BD)
 */
export async function notifyClinic(
  clinicId: string,
  type: 'cita' | 'cita_cancelada',
  title: string,
  body: string,
  data: AppointmentNotificationData
): Promise<void> {
  try {
    const prisma = getPrismaClient();
    const notif = await prisma.clinic_notifications.create({
      data: {
        id: randomUUID(),
        clinic_id: clinicId,
        type,
        title,
        body,
        is_read: false,
        data: data as any,
      },
    });
    console.log(`✅ [NOTIFICATIONS] Notificación de clínica creada: ${type} - ${clinicId}`);

    // Realtime: notification:new (clinic room)
    emitToClinic(clinicId, 'notification:new', {
      scope: 'clinic',
      clinicId,
      notification: {
        id: notif.id,
        type: notif.type,
        title: notif.title,
        body: notif.body,
        is_read: notif.is_read,
        data: notif.data,
        created_at: notif.created_at,
      },
    });
  } catch (error: any) {
    console.error(`❌ [NOTIFICATIONS] Error al crear notificación de clínica:`, error.message);
    logger.error('Error creating clinic notification', error);
    // No lanzar error, solo registrar
  }
}

/**
 * Envía email al médico
 */
export async function sendEmailToDoctor(
  doctorEmail: string,
  doctorName: string,
  clinicName: string,
  appointment: AppointmentNotificationData,
  clinicAddress?: string,
  subject?: string,
  patientContact?: { phone?: string; email?: string },
  payment?: { amount?: number; isPaid?: boolean }
): Promise<void> {
  try {
    const emailSubject = subject || `Nueva cita agendada - ${clinicName}`;
    const emailHtml = generateDoctorNewAppointmentEmail({
      doctorName,
      clinicName,
      patientName: appointment.patient_name || 'Paciente',
      patientPhone: patientContact?.phone,
      patientEmail: patientContact?.email,
      date: appointment.date,
      time: appointment.time,
      reason: appointment.reason,
      clinicAddress: clinicAddress || 'Dirección no especificada',
      isAesthetic: appointment.is_aesthetic,
      amount: payment?.amount,
      isPaid: payment?.isPaid,
    });

    await sendEmail({
      to: doctorEmail,
      subject: emailSubject,
      html: emailHtml,
    });
  } catch (error: any) {
    console.error(`❌ [NOTIFICATIONS] Error al enviar email a médico:`, error.message);
    logger.error('Error sending email to doctor', error);
  }
}

/**
 * Envía email a la clínica
 */
export async function sendEmailToClinic(
  clinicEmail: string,
  clinicName: string,
  appointment: AppointmentNotificationData
): Promise<void> {
  try {
    const emailHtml = generateClinicNewAppointmentEmail({
      doctorName: appointment.doctor_name || 'Médico',
      doctorSpecialty: appointment.doctor_specialty || 'Especialidad',
      patientName: appointment.patient_name || 'Paciente',
      date: appointment.date,
      time: appointment.time,
      reason: appointment.reason,
    });

    await sendEmail({
      to: clinicEmail,
      subject: `Nueva cita agendada - ${clinicName}`,
      html: emailHtml,
    });
  } catch (error: any) {
    console.error(`❌ [NOTIFICATIONS] Error al enviar email a clínica:`, error.message);
    logger.error('Error sending email to clinic', error);
  }
}

/**
 * Envía email al paciente
 */
export async function sendEmailToPatient(
  patientEmail: string,
  patientName: string,
  clinicName: string,
  appointment: AppointmentNotificationData,
  clinicAddress?: string,
  subject: string = 'Tu cita ha sido confirmada',
  isReminder: boolean = false
): Promise<void> {
  try {
    let emailHtml: string;
    
    if (isReminder) {
      emailHtml = generatePatientReminderEmail({
        patientName,
        doctorName: appointment.doctor_name || 'Médico',
        clinicName,
        clinicAddress: clinicAddress || 'Dirección no especificada',
        date: appointment.date,
        time: appointment.time,
        isAesthetic: appointment.is_aesthetic,
      });
    } else if (subject.includes('cancelada')) {
      emailHtml = generatePatientCancellationEmail({
        patientName,
        date: appointment.date,
        time: appointment.time,
        doctorName: appointment.doctor_name || 'Médico',
        clinicName,
        isAesthetic: appointment.is_aesthetic,
      });
    } else {
      emailHtml = generatePatientNewAppointmentEmail({
        patientName,
        doctorName: appointment.doctor_name || 'Médico',
        doctorSpecialty: appointment.doctor_specialty || 'Especialidad',
        clinicName,
        clinicAddress: clinicAddress || 'Dirección no especificada',
        date: appointment.date,
        time: appointment.time,
        reason: appointment.reason,
        isAesthetic: appointment.is_aesthetic,
      });
    }

    await sendEmail({
      to: patientEmail,
      subject: `${subject} - ${clinicName}`,
      html: emailHtml,
    });
  } catch (error: any) {
    console.error(`❌ [NOTIFICATIONS] Error al enviar email a paciente:`, error.message);
    logger.error('Error sending email to patient', error);
  }
}

/**
 * Datos del proveedor para citas SIN clínica (médico o centro estético
 * independiente). Sin esto los correos decían "Clínica" y trataban al centro
 * estético como "Dr.".
 */
export interface IndependentProviderInfo {
  name?: string | null;
  address?: string | null;
  isAesthetic?: boolean;
  /** true si la canceló el propio proveedor: no se le envía correo a él mismo. */
  cancelledByProvider?: boolean;
}

function providerPhrase(name: string, isAesthetic?: boolean): string {
  return isAesthetic ? `en ${name}` : `con el Dr. ${name}`;
}

/**
 * Envía notificación cuando se cancela una cita
 */
export async function notifyAppointmentCancelled(
  appointment: any,
  clinic: any,
  doctor: any,
  patient: any,
  provider?: IndependentProviderInfo
): Promise<void> {
  const establishmentName = clinic?.name || provider?.name || "DOCALINK";
  const isAesthetic = Boolean(provider?.isAesthetic);
  try {
    const prisma = getPrismaClient();
    
    // Notificar a la clínica
    if (clinic?.id) {
      const appointmentDate = appointment.scheduled_for ? new Date(appointment.scheduled_for) : null;
      const dateStr = formatDate(appointmentDate);
      const timeStr = formatTime(appointmentDate);
      
      await notifyClinic(
        clinic.id,
        'cita_cancelada',
        'Cita cancelada',
        `Dr. ${doctor?.name || 'Médico'} - ${patient?.full_name || 'Paciente'} - ${dateStr} ${timeStr}`,
        {
          appointment_id: appointment.id,
          doctor_id: doctor?.id,
          doctor_name: doctor?.name,
          patient_id: patient?.id,
          patient_name: patient?.full_name,
          date: dateStr,
          time: timeStr,
          reason: appointment.reason || undefined,
        }
      );
    }
    
    // Enviar email al médico (si está activo)
    if (doctor?.email && doctor?.is_active && !provider?.cancelledByProvider) {
      const appointmentDate = appointment.scheduled_for ? new Date(appointment.scheduled_for) : null;
      const emailHtml = generateDoctorCancellationEmail({
        doctorName: doctor.name || 'Médico',
        patientName: patient?.full_name || 'Paciente',
        date: formatDate(appointmentDate),
        time: formatTime(appointmentDate),
      });
      
      await sendEmail({
        to: doctor.email,
        subject: `Cita cancelada - ${establishmentName}`,
        html: emailHtml,
      });
    }
    
    // Enviar email al paciente
    if (patient?.users?.email) {
      const appointmentDate = appointment.scheduled_for ? new Date(appointment.scheduled_for) : null;
      await sendEmailToPatient(
        patient.users.email,
        patient.full_name || 'Paciente',
        establishmentName,
        {
          appointment_id: appointment.id,
          doctor_id: doctor?.id,
          doctor_name: doctor?.name,
          patient_id: patient.id,
          patient_name: patient.full_name,
          date: formatDate(appointmentDate),
          time: formatTime(appointmentDate),
          reason: appointment.reason || undefined,
          is_aesthetic: isAesthetic,
        },
        clinic?.address || provider?.address || undefined,
        'Tu cita ha sido cancelada'
      );
    }

    // Enviar push notification al paciente
    if (patient?.id) {
      const appointmentDate = appointment.scheduled_for ? new Date(appointment.scheduled_for) : null;
      const dateStr = formatDate(appointmentDate);
      const timeStr = formatTime(appointmentDate);
      await patientNotificationService.create({
        patientId: patient.id,
        type: 'cita',
        title: 'Cita Cancelada',
        body: `Tu cita ${providerPhrase(doctor?.name || (isAesthetic ? 'el centro estético' : 'Médico'), isAesthetic)} programada para el ${dateStr} a las ${timeStr} ha sido cancelada.`,
        data: {
          appointmentId: appointment.id,
          status: 'cancelled'
        }
      });
    }
  } catch (error: any) {
    console.error(`❌ [NOTIFICATIONS] Error al notificar cancelación:`, error.message);
    logger.error('Error notifying appointment cancellation', error);
  }
}

/**
 * Envía notificación cuando se confirma una cita
 */
export async function notifyAppointmentConfirmed(
  appointment: any,
  clinic: any,
  doctor: any,
  patient: any,
  provider?: IndependentProviderInfo
): Promise<void> {
  const establishmentName = clinic?.name || provider?.name || "DOCALINK";
  const establishmentAddress = clinic?.address || provider?.address || "Dirección no especificada";
  const isAesthetic = Boolean(provider?.isAesthetic);
  try {
    console.log(`✅ [NOTIFICATIONS] Cita confirmada: ${appointment.id}`);
    
    const appointmentDate = appointment.scheduled_for ? new Date(appointment.scheduled_for) : null;
    
    // Enviar email de confirmación al paciente (asíncrono, no bloquea)
    if (patient?.users?.email && appointmentDate) {
      const patientEmail = patient.users.email;
      const patientName = patient.full_name || 'Paciente';
      const clinicName = establishmentName;
      const clinicAddress = establishmentAddress;
      
      console.log(`📧 [NOTIFICATIONS] Iniciando envío de email de confirmación a: ${patientEmail}`);
      
      sendEmailToPatient(
        patientEmail,
        patientName,
        clinicName,
        {
          appointment_id: appointment.id,
          doctor_id: doctor?.id,
          doctor_name: doctor?.name,
          doctor_specialty: doctor?.specialty || 'Especialidad',
          patient_id: patient.id,
          patient_name: patient.full_name,
          date: formatDate(appointmentDate),
          time: formatTime(appointmentDate),
          reason: appointment.reason || undefined,
          is_aesthetic: isAesthetic,
        },
        clinicAddress,
        'Tu cita ha sido confirmada',
        false // isReminder = false (es confirmación, no recordatorio)
      )
        .then(() => {
          console.log(`✅ [NOTIFICATIONS] Email de confirmación enviado exitosamente a: ${patientEmail}`);
        })
        .catch((error: any) => {
          console.error(`❌ [NOTIFICATIONS] ERROR al enviar email de confirmación a ${patientEmail}:`, error.message);
        });
    }
    
    // Si la cita es para mañana, también enviar recordatorio inmediatamente
    if (appointmentDate) {
      const tomorrowRange = ecuadorDayRangeUtc(1);

      // Si la cita es para mañana, enviar recordatorio
      if (appointmentDate >= tomorrowRange.start && appointmentDate <= tomorrowRange.end) {
        if (patient?.users?.email) {
          const patientEmail = patient.users.email;
          console.log(`📧 [NOTIFICATIONS] Cita es para mañana, enviando recordatorio a: ${patientEmail}`);
          
          sendEmailToPatient(
            patientEmail,
            patient.full_name || 'Paciente',
            establishmentName,
            {
              appointment_id: appointment.id,
              doctor_id: doctor?.id,
              doctor_name: doctor?.name,
              patient_id: patient.id,
              patient_name: patient.full_name,
              date: formatDate(appointmentDate),
              time: formatTime(appointmentDate),
              reason: appointment.reason || undefined,
              is_aesthetic: isAesthetic,
            },
            clinic?.address || provider?.address || undefined,
            'Recordatorio: Tu cita es mañana',
            true // isReminder = true
          )
            .then(() => {
              console.log(`✅ [NOTIFICATIONS] Recordatorio enviado exitosamente a: ${patientEmail}`);
            })
            .catch((error: any) => {
              console.error(`❌ [NOTIFICATIONS] ERROR al enviar recordatorio a ${patientEmail}:`, error.message);
            });
        }
      } else {
        console.log(`📅 [NOTIFICATIONS] Recordatorio 24h antes se enviará automáticamente mediante job/cron`);
      }
    }

    // Enviar push notification al paciente
    if (patient?.id && appointmentDate) {
      const dateStr = formatDate(appointmentDate);
      const timeStr = formatTime(appointmentDate);
      await patientNotificationService.create({
        patientId: patient.id,
        type: 'cita',
        title: 'Cita Confirmada',
        body: `Tu cita ${providerPhrase(doctor?.name || (isAesthetic ? 'el centro estético' : 'Médico'), isAesthetic)} ha sido confirmada para el ${dateStr} a las ${timeStr}.`,
        data: {
          appointmentId: appointment.id,
          status: 'confirmed'
        }
      });
    }
  } catch (error: any) {
    console.error(`❌ [NOTIFICATIONS] Error al notificar confirmación:`, error.message);
    logger.error('Error notifying appointment confirmation', error);
  }
}

/**
 * Envía notificación cuando se crea una nueva cita
 */
export async function notifyNewAppointment(
  appointment: any,
  clinic: any,
  doctor: any,
  patient: any
): Promise<void> {
  try {
    const prisma = getPrismaClient();
    const appointmentDate = appointment.scheduled_for ? new Date(appointment.scheduled_for) : null;
    const dateStr = formatDate(appointmentDate);
    const timeStr = formatTime(appointmentDate);
    
    // Notificar a la clínica
    if (clinic?.id) {
      await notifyClinic(
        clinic.id,
        'cita',
        'Nueva cita agendada',
        `Dr. ${doctor?.name || 'Médico'} - ${patient?.full_name || 'Paciente'} - ${dateStr} ${timeStr}`,
        {
          appointment_id: appointment.id,
          doctor_id: doctor?.id,
          doctor_name: doctor?.name,
          doctor_specialty: doctor?.specialty,
          patient_id: patient?.id,
          patient_name: patient?.full_name,
          date: dateStr,
          time: timeStr,
          reason: appointment.reason || undefined,
        }
      );
    }
    
    // Enviar email a la clínica
    if (clinic?.users?.email) {
      await sendEmailToClinic(
        clinic.users.email,
        clinic.name,
        {
          appointment_id: appointment.id,
          doctor_id: doctor?.id,
          doctor_name: doctor?.name,
          doctor_specialty: doctor?.specialty,
          patient_id: patient?.id,
          patient_name: patient?.full_name,
          date: dateStr,
          time: timeStr,
          reason: appointment.reason || undefined,
        }
      );
    }
    
    // Enviar email al médico (si está activo)
    if (doctor?.email && doctor?.is_active) {
      await sendEmailToDoctor(
        doctor.email,
        doctor.name || 'Médico',
        clinic?.name || 'Clínica',
        {
          appointment_id: appointment.id,
          doctor_id: doctor.id,
          doctor_name: doctor.name,
          doctor_specialty: doctor.specialty,
          patient_id: patient?.id,
          patient_name: patient?.full_name,
          date: dateStr,
          time: timeStr,
          reason: appointment.reason || undefined,
        },
        clinic?.address
      );
    }
    
    // Enviar email al paciente
    if (patient?.users?.email) {
      await sendEmailToPatient(
        patient.users.email,
        patient.full_name || 'Paciente',
        clinic?.name || 'Clínica',
        {
          appointment_id: appointment.id,
          doctor_id: doctor?.id,
          doctor_name: doctor?.name,
          doctor_specialty: doctor?.specialty,
          patient_id: patient.id,
          patient_name: patient.full_name,
          date: dateStr,
          time: timeStr,
          reason: appointment.reason || undefined,
        },
        clinic?.address,
        'Tu cita ha sido confirmada'
      );
    }
  } catch (error: any) {
    console.error(`❌ [NOTIFICATIONS] Error al notificar nueva cita:`, error.message);
    logger.error('Error notifying new appointment', error);
  }
}

// Helpers
export function formatDate(date: Date | null | undefined): string {
  if (!date) return '';
  const { y, m, d } = ecuadorDateParts(new Date(date));
  const days = ['Domingo', 'Lunes', 'Martes', 'Miércoles', 'Jueves', 'Viernes', 'Sábado'];
  const months = ['Enero', 'Febrero', 'Marzo', 'Abril', 'Mayo', 'Junio', 'Julio', 'Agosto', 'Septiembre', 'Octubre', 'Noviembre', 'Diciembre'];
  const weekday = new Date(Date.UTC(y, m - 1, d)).getUTCDay();
  return `${days[weekday]}, ${d} de ${months[m - 1]} de ${y}`;
}

export function formatTime(date: Date | null | undefined): string {
  if (!date) return '';
  const { hh: hours, mm: minutes } = ecuadorDateParts(new Date(date));
  const ampm = hours >= 12 ? 'PM' : 'AM';
  const displayHours = hours % 12 || 12;
  return `${String(displayHours).padStart(2, '0')}:${String(minutes).padStart(2, '0')} ${ampm}`;
}
