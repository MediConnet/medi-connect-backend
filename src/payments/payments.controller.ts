import { APIGatewayProxyEventV2, APIGatewayProxyResult } from "aws-lambda";
import { randomBytes, randomUUID, createHash } from "crypto";
import { ECUADOR_TZ, formatEcuadorDateLong, formatEcuadorTime } from "../shared/ecuador-time";
import { AuthContext, requireAuth } from "../shared/auth";
import { logger } from "../shared/logger";
import { getPrismaClient } from "../shared/prisma";
import {
  errorResponse,
  internalErrorResponse,
  notFoundResponse,
  successResponse,
} from "../shared/response";
import { getNuveiEnvMode, nuveiService } from "./nuvei.service";
import { PAYOUT_TYPE_CLINIC, PAYOUT_TYPE_DOCTOR } from "../shared/constants";
import { describeAppointmentWith } from "../shared/appointment-text";
import { resolveCommissionPercent } from "../shared/commission";

/**
 * Genera un ID de transacción corto y único (Máx 15 chars)
 * Formato: TX-xxxxxxxxx
 */
const generateClientTransactionId = (): string => {
  const randomPart = randomBytes(6).toString("hex").toUpperCase();
  return `TX-${randomPart}`;
};

/**
 * Helper para enviar el correo de confirmación de pago obligatorio requerido por Nuvei
 */
export async function sendPaymentConfirmationEmailHelper(
  appointmentId: string,
  amount: number,
  transactionId: string,
  authorizationCode: string
) {
  try {
    const prisma = getPrismaClient();
    const appointment = await prisma.appointments.findUnique({
      where: { id: appointmentId },
      include: {
        patients: {
          include: {
            users: true,
          },
        },
        providers: {
          include: {
            service_categories: { select: { slug: true } },
            users: { select: { email: true } },
          },
        },
        specialties: true,
        clinics: true,
        provider_branches: true,
      },
    });

    if (!appointment || !appointment.patients?.users?.email) {
      console.warn(`⚠️ [PAYMENTS] No se pudo enviar el correo de confirmación: Cita o email del paciente no encontrado.`);
      return;
    }

    const patientName = appointment.patients?.full_name || "Paciente";

    const doctorName = appointment.providers?.commercial_name || "Médico";
    const doctorSpecialty = appointment.specialties?.name || "Medicina General";
    const clinicName = appointment.providers?.commercial_name || appointment.clinics?.name || "DocaLink";
    const clinicAddress = (appointment as any).provider_branches?.address_text || undefined;
    const isAestheticProvider = appointment.providers?.service_categories?.slug === "aesthetic";
    
    const formattedDate = appointment.scheduled_for ? appointment.scheduled_for.toLocaleDateString("es-ES", {
      timeZone: ECUADOR_TZ,
      day: "numeric",
      month: "long",
      year: "numeric",
    }) : "";

    const formattedTime = appointment.scheduled_for ? formatEcuadorTime(appointment.scheduled_for) : "";

    const { sendEmail } = await import("../shared/email-adapter");
    const { generatePaymentConfirmationEmail } = await import("../shared/email");

    const emailHtml = generatePaymentConfirmationEmail({
      patientName,
      doctorName,
      doctorSpecialty,
      clinicName,
      clinicAddress,
      date: formattedDate,
      time: formattedTime,
      amount,
      transactionId,
      authorizationCode,
      isAesthetic: isAestheticProvider,
      googleMapsUrl: (appointment as any).provider_branches?.google_maps_url ?? null,
      latitude: (appointment as any).provider_branches?.latitude ?? null,
      longitude: (appointment as any).provider_branches?.longitude ?? null,
    });

    await sendEmail({
      to: appointment.patients.users.email,
      subject: `Comprobante de Pago - Cita ${describeAppointmentWith({ providerName: doctorName, isAesthetic: isAestheticProvider })}`,
      html: emailHtml,
    });

    console.log(`✉️ [PAYMENTS] Correo de confirmación de pago enviado a: ${appointment.patients.users.email}`);

    // Email de nueva cita (ya pagada) al proveedor
    const providerEmail = appointment.providers?.users?.email;
    if (providerEmail) {
      const { generateDoctorNewAppointmentEmail } = await import("../shared/email");
      await sendEmail({
        to: providerEmail,
        subject: `Nueva cita agendada - ${doctorName}`,
        html: generateDoctorNewAppointmentEmail({
          doctorName,
          clinicName,
          patientName,
          patientPhone: appointment.patients?.phone || undefined,
          patientEmail: appointment.patients.users.email,
          date: formattedDate,
          time: formattedTime,
          reason: appointment.reason || undefined,
          clinicAddress: clinicAddress || "Dirección no especificada",
          isAesthetic: isAestheticProvider,
          amount,
          isPaid: true,
        }),
      }).catch((err: any) => console.error("❌ [PAYMENTS] Error enviando email al proveedor:", err.message));
    }
  } catch (err: any) {
    console.error("❌ [PAYMENTS] Error al enviar correo de confirmación de pago:", err.message);
  }
}

/**
 * Procesa un pago directo con tarjeta tokenizada usando Nuvei (Paymentez)
 * POST /api/payments/charge
 */
export async function processNuveiPayment(
  event: APIGatewayProxyEventV2,
): Promise<APIGatewayProxyResult> {
  console.log("💰 [PAYMENTS] Iniciando procesamiento de pago con Nuvei...");

  const authResult = await requireAuth(event);
  if ("statusCode" in authResult) return authResult;
  const authContext = authResult as AuthContext;

  const prisma = getPrismaClient();

  try {
    let body;
    try {
      body =
        typeof event.body === "string" ? JSON.parse(event.body) : event.body;
    } catch (e) {
      return errorResponse("Invalid JSON body", 400);
    }

    if (!body || !body.appointmentId || !body.cardToken) {
      return errorResponse("Los campos appointmentId y cardToken son requeridos", 400);
    }

    const cardType = (body.cardType || "credit").toLowerCase();
    if (cardType !== "credit" && cardType !== "debit") {
      return errorResponse("El tipo de tarjeta debe ser 'credit' o 'debit'", 400);
    }

    const appointment = await prisma.appointments.findUnique({
      where: { id: body.appointmentId },
      include: {
        patients: {
          include: {
            users: true
          }
        },
        providers: {
          include: {
            service_categories: { select: { slug: true } },
          },
        },
        provider_branches: true,
      },
    });

    if (!appointment) return notFoundResponse("Cita no encontrada");

    // Validar seguridad
    if (appointment.patients?.user_id !== authContext.user.id) {
      return errorResponse("No tienes permiso para pagar esta cita", 403);
    }

    // Validar estado
    if (!["PENDING_PAYMENT", "PROCESSING"].includes(appointment.status || "")) {
      return errorResponse(
        `No se puede pagar una cita en estado: ${appointment.status}`,
        400,
      );
    }

    if (appointment.is_paid) {
      return errorResponse("Esta cita ya se encuentra pagada", 400);
    }

    // --- IDEMPOTENCIA ---
    // Verificar si ya existe un pago PAID para esta cita (protege contra doble tap y retries de red)
    const existingPaid = await prisma.payments.findFirst({
      where: { appointment_id: appointment.id, status: "PAID" },
    });
    if (existingPaid) {
      console.log(`⚠️ [IDEMPOTENCY] Pago duplicado detectado para cita ${appointment.id} — retornando éxito sin cobrar.`);
      return successResponse({ status: "success", message: "El pago ya fue procesado anteriormente." });
    }

    // --- LOCK ATÓMICO ---
    // Pasar a PROCESSING de forma atómica: solo una petición puede hacer este cambio.
    // Si llegan 2 peticiones simultáneas para el mismo appointmentId, solo una tendrá count > 0.
    const locked = await prisma.appointments.updateMany({
      where: { id: appointment.id, status: "PENDING_PAYMENT" },
      data: { status: "PROCESSING" },
    });
    if (locked.count === 0) {
      console.warn(`⚠️ [LOCK] No se pudo adquirir lock para cita ${appointment.id} — ya está siendo procesada.`);
      return errorResponse("El pago ya está siendo procesado. Por favor espera un momento.", 409);
    }
    console.log(`🔒 [LOCK] Cita ${appointment.id} pasó a PROCESSING — lock adquirido.`);

    const costDecimal = Number(appointment.cost);

    console.log(`💰 [DEBUG] Costo Consulta (USD): ${costDecimal}`);

    if (isNaN(costDecimal) || costDecimal <= 0) {
      return errorResponse(
        `El costo de la consulta ($${costDecimal}) no es válido para procesar el pago.`,
        400,
      );
    }

    // Obtener comisiones desde la base de datos (admin_settings)
    let settings = await prisma.admin_settings.findUnique({
      where: { id: 1 },
    });
    if (!settings) {
      settings = await prisma.admin_settings.create({
        data: { id: 1 },
      });
    }

    const commissionPercent = resolveCommissionPercent(appointment, settings);

    const platformFee = Number((costDecimal * (commissionPercent / 100)).toFixed(2));
    const providerAmount = Number((costDecimal - platformFee).toFixed(2));

    // Cálculo informativo del costo de Nuvei + Banco
    let gatewayFee = 0;
    if (cardType === "credit") {
      // 6.345% del total + $0.046 (3DS)
      gatewayFee = Number((costDecimal * 0.06345 + 0.046).toFixed(2));
    } else {
      // 2.875% del total + $0.046 (3DS)
      gatewayFee = Number((costDecimal * 0.02875 + 0.046).toFixed(2));
    }

    console.log(
      `💰 [DEBUG] Comisión plataforma (${commissionPercent}%): $${platformFee} | Fee Nuvei: $${gatewayFee} | Neto médico: $${providerAmount}`
    );

    const clientTransactionId = generateClientTransactionId();

    const doctorName = appointment.providers?.commercial_name || "Doctor";
    const branchName = appointment.provider_branches?.name || "Consultorio";
    const description = `Consulta - ${doctorName} (${branchName})`;

    // Registrar el pago inicialmente como PENDING
    const paymentId = randomUUID();
    const payment = await prisma.payments.create({
      data: {
        id: paymentId,
        appointment_id: appointment.id,
        amount_total: costDecimal,
        provider_amount: providerAmount,
        platform_fee: platformFee,
        gateway_fee: gatewayFee,
        status: "PENDING",
        payment_source: "NUVEI",
        payment_method: cardType.toUpperCase(),
        external_transaction_id: clientTransactionId,
        clinic_id: appointment.clinic_id || null,
      },
    });

    // Calcular IVA 15% requerido por el perfil de la cuenta de Nuvei
    const vat = Number((costDecimal * 0.15 / 1.15).toFixed(2));
    const taxableAmount = Number((costDecimal - vat).toFixed(2));

    // Llamar a la API de Nuvei para procesar el cargo
    const nuveiResult = await nuveiService.debitWithToken({
      cardToken: body.cardToken,
      userId: authContext.user.id,
      userEmail: appointment.patients?.users?.email || authContext.user.email || "paciente@docalink.com",
      userPhone: body.userPhone || undefined,
      amount: costDecimal,
      description: description,
      devReference: clientTransactionId,
      vat,
      taxableAmount,
    });

    console.log("📡 [NUVEI] Respuesta recibida:", JSON.stringify(nuveiResult));

    const status = nuveiResult?.transaction?.status || "";
    const statusDetail = Number(nuveiResult?.transaction?.status_detail);
    const transactionId = nuveiResult?.transaction?.id;
    const authorizationCode = nuveiResult?.transaction?.authorization_code;

    // Transacción Exitosa: Status "success" y status_detail 3
    if (status === "success" && statusDetail === 3) {
      await prisma.payments.update({
        where: { id: payment.id },
        data: {
          status: "PAID",
          external_transaction_id: transactionId, // Guardar el ID de transacción real de Nuvei
        },
      });

      const updatedApp = await prisma.appointments.update({
        where: { id: appointment.id },
        data: {
          status: "CONFIRMED",
          is_paid: true,
        },
        include: {
          providers: {
            select: {
              commercial_name: true,
              service_categories: { select: { slug: true } },
            },
          },
          clinics: { select: { name: true } },
        },
      });

      // Enviar correo de confirmación de pago obligatorio requerido por Nuvei
      sendPaymentConfirmationEmailHelper(
        appointment.id,
        costDecimal,
        transactionId || "N/A",
        authorizationCode || "AUT-N/A"
      ).catch(err => console.error("❌ [PAYMENTS] Error en envío de email de confirmación:", err));

      // Enviar notificaciones push
      if (updatedApp.patient_id) {
        const formattedDoctorName = updatedApp.providers?.commercial_name || "Médico";
        const withProvider = describeAppointmentWith({
          providerName: formattedDoctorName,
          isAesthetic: updatedApp.providers?.service_categories?.slug === "aesthetic",
          clinicName: updatedApp.clinics?.name,
        });
        const formattedDate = updatedApp.scheduled_for ? formatEcuadorDateLong(updatedApp.scheduled_for) : "";
        const formattedTime = updatedApp.scheduled_for ? formatEcuadorTime(updatedApp.scheduled_for) : "";

        const { patientNotificationService } = await import("../shared/patient-notification.service");
        await patientNotificationService.create({
          patientId: updatedApp.patient_id,
          type: "cita",
          title: "Pago Exitoso y Cita Confirmada",
          body: `Tu pago fue procesado con éxito. Tu cita ${withProvider} está confirmada para el ${formattedDate} a las ${formattedTime}.`,
          data: {
            targetScreen: "Citas",
            appointmentId: updatedApp.id,
          },
        }).catch((err: any) => console.error("❌ [PAYMENTS] Error enviando push:", err.message));
      }

      // Crear el payout correspondiente (clínica o médico independiente)
      const payoutId = randomUUID();
      const isClinicAppointment = !!updatedApp.clinic_id;
      let finalProviderId = appointment.provider_id || null;

      if (isClinicAppointment && updatedApp.clinic_id) {
        finalProviderId = updatedApp.clinic_id;
        
        // Bypassear el constraint de llave foránea creando un provider placeholder para la clínica si no existe
        const existingProvider = await prisma.providers.findUnique({
          where: { id: updatedApp.clinic_id }
        });
        
        if (!existingProvider) {
          console.log(`🏥 [PAYMENTS] Creando provider placeholder para clínica: ${updatedApp.clinic_id}`);
          const clinic = await prisma.clinics.findUnique({
            where: { id: updatedApp.clinic_id }
          });
          
          await prisma.providers.create({
            data: {
              id: updatedApp.clinic_id,
              user_id: clinic?.user_id || null,
              commercial_name: clinic?.name || "Clínica",
              verification_status: "APPROVED"
            }
          }).catch((err: any) => console.error("❌ [PAYMENTS] Error creando provider placeholder para clínica:", err.message));
        }
      }

      await prisma.payouts.create({
        data: {
          id: payoutId,
          provider_id: finalProviderId,
          total_amount: providerAmount,
          currency: "USD",
          status: "pending",
          payout_type: isClinicAppointment ? PAYOUT_TYPE_CLINIC : PAYOUT_TYPE_DOCTOR,
          payments: { connect: { id: payment.id } },
        },
      });
      console.log(`📦 [PAYMENTS] Payout creado: tipo=${isClinicAppointment ? "clinic" : "doctor"}, monto=$${providerAmount}`);

      console.log(`✅ [PAYMENTS] Transacción ${transactionId} aprobada y cita confirmada.`);

      return successResponse({
        status: "success",
        transactionId: transactionId,
        authorizationCode: authorizationCode,
        amount: costDecimal,
      });
    } else if (
      String(status) === "0" ||
      String(status).toLowerCase() === "pending" ||
      [0, 1, 35].includes(statusDetail)
    ) {
      // Mismo caso que en el webhook: 3-D Secure en curso. El cobro no esta
      // rechazado, solo sin resolver todavia, asi que la cita se queda esperando
      // y es el webhook quien decide. Cancelar aqui dejaba cobros sin cita.
      console.log(
        `⏳ [PAYMENTS] Cobro en proceso (status=${status}, detail=${statusDetail}). Cita ${appointment.id} en espera del webhook.`,
      );
      return successResponse({
        status: "pending",
        transactionId: transactionId,
        amount: costDecimal,
      });
    } else {
      // Transacción rechazada o fallida
      // Liberar el horario inmediatamente para que otros pacientes puedan reservarlo
      await prisma.payments.update({
        where: { id: payment.id },
        data: { status: "FAILED" },
      });
      await prisma.appointments.update({
        where: { id: appointment.id },
        data: { status: "CANCELLED" },
      });

      console.warn(`❌ [PAYMENTS] Pago fallido. Status: ${status}, Detail: ${statusDetail} — cita ${appointment.id} cancelada y slot liberado.`);
      return errorResponse(
        nuveiResult?.transaction?.message || "La transacción fue rechazada. Por favor verifica tus fondos o intenta con otra tarjeta.",
        400
      );
    }

  } catch (error: any) {
    let detailedError = error.message;
    if (error.response?.data) {
      detailedError = JSON.stringify(error.response.data);
    }
    console.error(`❌ Error en processNuveiPayment:`, detailedError);
    logger.error("Payment processing failed", error);

    return internalErrorResponse(
      "No se pudo procesar el pago. Por favor intenta de nuevo."
    );
  }
}

/**
 * Webhook/Callback de Nuvei (Paymentez)
 * Recibe notificaciones asíncronas de la pasarela
 */
export async function handleNuveiWebhook(
  event: APIGatewayProxyEventV2,
): Promise<APIGatewayProxyResult> {
  console.log("🔔 [PAYMENTS] Webhook Nuvei invocado");

  const prisma = getPrismaClient();

  try {
    let body;
    try {
      body =
        typeof event.body === "string" ? JSON.parse(event.body) : event.body;
    } catch (e) {
      console.error("❌ [WEBHOOK] Error de deserialización:", e);
      return {
        statusCode: 400,
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ success: false }),
      };
    }

    // CAPTURAR EL JSON COMPLETO DE CALLBACK
    console.log("🔔 [PAYMENTS] Webhook Nuvei invocado con payload completo:", JSON.stringify(body, null, 2));
    logger.info("Nuvei webhook callback full payload received", { body });

    const transaction = body?.transaction;
    const clientTransactionId = transaction?.dev_reference;
    const status = transaction?.status;
    const statusDetail = Number(transaction?.status_detail);
    const transactionId = transaction?.id;

    if (!clientTransactionId) {
      console.warn("⚠️ [WEBHOOK] Sin dev_reference en el cuerpo:", body);
      return {
        statusCode: 400,
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ success: false }),
      };
    }

    const payment = await prisma.payments.findFirst({
      where: {
        OR: [
          { external_transaction_id: clientTransactionId },
          { external_transaction_id: transactionId }
        ]
      },
    });

    if (!payment) {
      console.warn(`⚠️ [WEBHOOK] Pago no encontrado: ${clientTransactionId} / ${transactionId}`);
      return {
        statusCode: 404,
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ success: false }),
      };
    }

    const isRefund = 
      (status === "success" || String(status) === "1" || String(status) === "7") && 
      (statusDetail === 7 || Number(statusDetail) === 7);

    if (isRefund) {
      console.log(`📡 [WEBHOOK] Procesando notificación de REEMBOLSO para dev_reference: ${clientTransactionId}`);
      await prisma.payments.update({
        where: { id: payment.id },
        data: {
          status: "REFUNDED",
        },
      });

      if (payment.payout_id) {
        await prisma.payouts.update({
          where: { id: payment.payout_id },
          data: { status: "cancelled" },
        }).catch((err: any) => console.error("❌ [WEBHOOK] Error al cancelar payout:", err.message));
      }

      console.log(`✅ [WEBHOOK] Reembolso procesado exitosamente para el pago: ${payment.id}`);
      return {
        statusCode: 200,
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ success: true }),
      };
    }

    if (payment.status === "PAID") {
      console.log(`ℹ️ [WEBHOOK] Transacción ya estaba procesada.`);
      return {
        statusCode: 200,
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ success: true }),
      };
    }

    const isApproved = 
      (status === "success" || String(status) === "1") && 
      (statusDetail === 3 || Number(statusDetail) === 3);

    // Nuvei avisa DOS veces cuando la tarjeta pasa por 3-D Secure: primero
    // "Authentication Pending" (status 0, status_detail 35) mientras el paciente
    // se autentica con su banco, y segundos despues el resultado de verdad.
    //
    // Ese primer aviso no es un rechazo. Tratarlo como tal cancelaba la cita, y
    // cuando llegaba la aprobacion ya no habia cita que confirmar: el paciente
    // quedaba cobrado y sin cita. Mientras la transaccion siga pendiente no se
    // toca nada; si la aprobacion nunca llega, el job de los 15 min libera el
    // horario igual que antes.
    const estaPendiente =
      !isApproved &&
      (String(status) === "0" ||
        String(status).toLowerCase() === "pending" ||
        [0, 1, 35].includes(Number(statusDetail)));

    if (estaPendiente) {
      console.log(
        `⏳ [WEBHOOK] Pago ${transactionId} todavia en proceso (status=${status}, detail=${statusDetail}, "${transaction?.message}"). La cita ${payment.appointment_id} se queda esperando el resultado definitivo.`,
      );
      return {
        statusCode: 200,
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ success: true }),
      };
    }

    if (isApproved) {
      // Una cita solo se confirma si en este momento seguia esperando el pago.
      //
      // El webhook puede llegar tarde: para entonces la cita pudo haberse
      // cancelado porque el paciente cerro la pasarela, porque la verificacion
      // del cliente agoto sus reintentos (3 intentos / 12 s) o porque el job de
      // limpieza la expiro a los 15 min. En esos casos el horario ya se libero y
      // pudo darse a otro paciente, asi que revivir la cita aqui creaba una cita
      // doble y mandaba la alerta de una cita que el paciente habia cancelado.
      const cita = payment.appointment_id
        ? await prisma.appointments.findUnique({
            where: { id: payment.appointment_id },
            select: { status: true, is_paid: true },
          })
        : null;

      const esperabaPago = ["PENDING_PAYMENT", "PROCESSING"].includes(
        cita?.status || "",
      );
      const yaConfirmada = cita?.status === "CONFIRMED" && cita?.is_paid === true;

      // Sin cita asociada no hay nada que revivir; ya confirmada es un webhook
      // repetido y se deja como esta.
      const sePuedeConfirmar = !payment.appointment_id || esperabaPago;
      const cobroHuerfano = !!payment.appointment_id && !esperabaPago && !yaConfirmada;

      await prisma.payments.update({
        where: { id: payment.id },
        data: {
          // El dinero se cobro igual, pero si la cita ya no existe el pago no es
          // un ingreso: queda en la cola de reembolsos del panel de admin.
          status: cobroHuerfano ? "REFUND_REQUESTED" : "PAID",
          paid_at: new Date(),
          external_transaction_id: transactionId, // ID de transacción real de Nuvei
        },
      });

      if (payment.appointment_id && sePuedeConfirmar) {
        await prisma.appointments.update({
          where: { id: payment.appointment_id },
          data: {
            status: "CONFIRMED",
            is_paid: true,
          },
        });

        // Enviar correo de confirmación de pago obligatorio requerido por Nuvei
        sendPaymentConfirmationEmailHelper(
          payment.appointment_id,
          Number(payment.amount_total) || 0,
          transactionId || "N/A",
          transaction?.authorization_code || "AUT-N/A"
        ).catch(err => console.error("❌ [PAYMENTS] Error en envío de email de confirmación (webhook):", err));

        console.log(`✅ [WEBHOOK] Pago ${transactionId} confirmado vía webhook.`);
      } else if (cobroHuerfano) {
        console.error(
          `⚠️ [WEBHOOK] Pago ${transactionId} aprobado pero la cita ${payment.appointment_id} ya estaba en estado ${cita?.status}. NO se confirma la cita; el pago queda como REFUND_REQUESTED para que administración lo devuelva.`,
        );
        logger.error(
          "Pago aprobado sobre una cita que ya no esperaba pago",
          new Error("Cobro sin cita reservable"),
          {
            paymentId: payment.id,
            appointmentId: payment.appointment_id,
            appointmentStatus: cita?.status,
            transactionId,
            amount: Number(payment.amount_total) || 0,
          },
        );
      } else {
        console.log(
          `ℹ️ [WEBHOOK] Pago ${transactionId} aprobado; la cita ${payment.appointment_id} ya estaba confirmada y pagada.`,
        );
      }
    } else {
      // Marcar pago como fallido y liberar el horario del doctor
      await prisma.payments.update({
        where: { id: payment.id },
        data: { status: "FAILED" },
      });
      if (payment.appointment_id) {
        // Mismo cuidado que al confirmar: solo se cancela si la cita seguia
        // esperando este pago. Si ya estaba confirmada y pagada (por ejemplo,
        // por otro intento que si prospero), un webhook de rechazo que llega
        // tarde no puede tumbarla.
        const cancelada = await prisma.appointments.updateMany({
          where: {
            id: payment.appointment_id,
            status: { in: ["PENDING_PAYMENT", "PROCESSING"] },
          },
          data: { status: "CANCELLED" },
        });

        if (cancelada.count > 0) {
          console.log(`❌ [WEBHOOK] Pago ${transactionId} fallido/rechazado — cita ${payment.appointment_id} cancelada y slot liberado.`);
        } else {
          console.log(`ℹ️ [WEBHOOK] Pago ${transactionId} fallido/rechazado; la cita ${payment.appointment_id} ya no esperaba pago, se deja como esta.`);
        }
      } else {
        console.log(`❌ [WEBHOOK] Pago ${transactionId} fallido/rechazado.`);
      }
    }

    return {
      statusCode: 200,
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ success: true }),
    };

  } catch (error: any) {
    console.error("❌ [WEBHOOK] Error interno:", error);
    return {
      statusCode: 500,
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ success: false }),
    };
  }

}

/**
 * Genera el Auth-Token cliente para que la App Móvil pueda tokenizar tarjetas directamente
 * GET /api/payments/client-auth
 */
export async function getClientAuthToken(
  event: APIGatewayProxyEventV2,
): Promise<APIGatewayProxyResult> {
  console.log("🔑 [PAYMENTS] Generando token de autenticación para cliente móvil...");

  try {
    const appCode = process.env.NUVEI_CLIENT_APP_CODE || "NUVEISTG-EC-CLIENT";
    const appKey = process.env.NUVEI_CLIENT_APP_KEY || "rvpKAv2tc49x6YL38fvtv5jJxRRiPs";

    const timestamp = Math.floor(Date.now() / 1000).toString();
    const signature = createHash("sha256").update(appKey + timestamp).digest("hex");
    const tokenString = `${appCode};${timestamp};${signature}`;
    const authToken = Buffer.from(tokenString).toString("base64");

    return successResponse({
      authToken,
      clientAppCode: appCode,
      clientAppKey: appKey,
    });
  } catch (error: any) {
    console.error("❌ Error en getClientAuthToken:", error.message);
    return internalErrorResponse("Failed to generate client auth token");
  }
}

/**
 * Inicializa una transacción en Nuvei y devuelve el ID de referencia para el Checkout modal
 * POST /api/payments/init-checkout
 */
export async function initNuveiCheckout(
  event: APIGatewayProxyEventV2,
): Promise<APIGatewayProxyResult> {
  console.log("💰 [PAYMENTS] Iniciando checkout con initReference en Nuvei...");

  const authResult = await requireAuth(event);
  if ("statusCode" in authResult) return authResult;
  const authContext = authResult as AuthContext;

  const prisma = getPrismaClient();

  try {
    let body;
    try {
      body = typeof event.body === "string" ? JSON.parse(event.body) : event.body;
    } catch (e) {
      return errorResponse("Invalid JSON body", 400);
    }

    if (!body || !body.appointmentId) {
      return errorResponse("El campo appointmentId es requerido", 400);
    }

    const appointment = await prisma.appointments.findUnique({
      where: { id: body.appointmentId },
      include: {
        patients: {
          include: {
            users: true
          }
        },
        providers: {
          include: {
            provider_branches: true,
            service_categories: { select: { slug: true } },
          }
        },
      },
    });

    if (!appointment) return notFoundResponse("Cita no encontrada");

    // Validar seguridad
    if (appointment.patients?.user_id !== authContext.user.id) {
      return errorResponse("No tienes permiso para pagar esta cita", 403);
    }

    // Validar estado
    if (!["PENDING_PAYMENT", "PROCESSING"].includes(appointment.status || "")) {
      return errorResponse(
        `No se puede pagar una cita en estado: ${appointment.status}`,
        400,
      );
    }

    if (appointment.is_paid) {
      return errorResponse("Esta cita ya se encuentra pagada", 400);
    }

    const costDecimal = Number(appointment.cost);

    if (isNaN(costDecimal) || costDecimal <= 0) {
      return errorResponse(
        `El costo de la consulta ($${costDecimal}) no es válido para procesar el pago.`,
        400,
      );
    }

    // Obtener comisiones desde la base de datos (admin_settings)
    let settings = await prisma.admin_settings.findUnique({
      where: { id: 1 },
    });
    if (!settings) {
      settings = await prisma.admin_settings.create({
        data: { id: 1 },
      });
    }

    const commissionPercent = resolveCommissionPercent(appointment, settings);

    const platformFee = Number((costDecimal * (commissionPercent / 100)).toFixed(2));
    const providerAmount = Number((costDecimal - platformFee).toFixed(2));

    // Estimar gateway fee usando tarjeta de crédito (6.345% + $0.046) - se ajusta al recibir el webhook
    const gatewayFee = Number((costDecimal * 0.06345 + 0.046).toFixed(2));

    const clientTransactionId = generateClientTransactionId();

    const doctorName = appointment.providers?.commercial_name || "Doctor";
    const branchName = appointment.providers?.provider_branches?.[0]?.name || "Consultorio";
    const description = `Consulta - ${doctorName} (${branchName})`;

    // Registrar el pago inicialmente como PENDING
    const paymentId = randomUUID();
    await prisma.payments.create({
      data: {
        id: paymentId,
        appointment_id: appointment.id,
        amount_total: costDecimal,
        provider_amount: providerAmount,
        platform_fee: platformFee,
        gateway_fee: gatewayFee,
        status: "PENDING",
        payment_source: "NUVEI",
        payment_method: "CARD",
        external_transaction_id: clientTransactionId,
        clinic_id: appointment.clinic_id || null,
      },
    });

    // Calcular IVA 15% requerido por el perfil de la cuenta de Nuvei
    const vat = Number((costDecimal * 0.15 / 1.15).toFixed(2));
    const taxableAmount = Number((costDecimal - vat).toFixed(2));

    // Llamar a Nuvei para inicializar la referencia del checkout
    const nuveiResult = await nuveiService.initReference({
      userId: authContext.user.id,
      userEmail: appointment.patients?.users?.email || authContext.user.email || "paciente@docalink.com",
      amount: costDecimal,
      description: description,
      devReference: clientTransactionId,
      vat,
      taxableAmount,
      phone: appointment.patients?.phone || undefined,
    });

    console.log("📡 [NUVEI] Referencia obtenida exitosamente:", JSON.stringify(nuveiResult));

    const checkoutReference = nuveiResult?.reference;

    if (!checkoutReference) {
      throw new Error("No se pudo obtener el ID de referencia de Nuvei.");
    }

    // Actualizar el pago en DB con la referencia del checkout (opcional, dev_reference ya está guardado)
    await prisma.payments.update({
      where: { id: paymentId },
      data: {
        external_transaction_id: clientTransactionId, // Guardamos devReference para emparejar webhook
      }
    });

    return successResponse({
      reference: checkoutReference,
      envMode: getNuveiEnvMode(),
      // URL oficial de Nuvei (por si se necesita abrir en navegador); no usar link/v3 inventado
      checkoutUrl: nuveiResult?.checkout_url || null,
    });

  } catch (error: any) {
    console.error("❌ Error en initNuveiCheckout:", error.message || error);
    return internalErrorResponse("No se pudo inicializar la referencia de pago de Nuvei");
  }
}

/**
 * Sirve la página HTML del checkout de Paymentez para el WebView móvil.
 * Al ser una URL real (no HTML inyectado), el documento tiene un origin real
 * y los postMessages del iframe de Paymentez llegan correctamente en iOS WKWebView.
 *
 * GET /api/payments/checkout-page/{reference}
 */
export async function getCheckoutPage(
  event: APIGatewayProxyEventV2,
): Promise<APIGatewayProxyResult> {
  const path = event.requestContext.http.path;
  const rawReference = decodeURIComponent(path.split("/api/payments/checkout-page/")[1] || "");
  const reference = rawReference.split("?")[0].trim();
  const envMode = getNuveiEnvMode();

  if (!reference || !/^[A-Za-z0-9._-]+$/.test(reference)) {
    return {
      statusCode: 400,
      headers: { "Content-Type": "text/plain" },
      body: "Missing or invalid reference",
    };
  }

  const safeReference = JSON.stringify(reference);
  const safeEnvMode = JSON.stringify(envMode);

  const html = `<!DOCTYPE html>
<html>
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0, maximum-scale=1.0, user-scalable=no">
  <meta http-equiv="Content-Security-Policy" content="default-src * 'self' 'unsafe-inline' 'unsafe-eval' data: blob:;">
  <title>Pago Seguro - Nuvei</title>
  <script>
    var originalLog = console.log;
    var originalError = console.error;
    console.log = function() {
      originalLog.apply(console, arguments);
      try { window.ReactNativeWebView.postMessage(JSON.stringify({ event: 'log', message: Array.prototype.join.call(arguments, ' ') })); } catch(e) {}
    };
    console.error = function() {
      originalError.apply(console, arguments);
      try { window.ReactNativeWebView.postMessage(JSON.stringify({ event: 'log', message: 'ERROR: ' + Array.prototype.join.call(arguments, ' ') })); } catch(e) {}
    };
    window.onerror = function(msg, src, line) {
      try { window.ReactNativeWebView.postMessage(JSON.stringify({ event: 'log', message: 'EXCEPTION: ' + msg + ' L' + line })); } catch(e) {}
      return false;
    };
    window.addEventListener('message', function(event) {
      try {
        console.log('MSG from ' + event.origin + ': ' + JSON.stringify(event.data));
        var data = typeof event.data === 'string' ? JSON.parse(event.data) : event.data;
        if (data && data.transaction) {
          window.ReactNativeWebView.postMessage(JSON.stringify({ event: 'response', data: data }));
        }
      } catch(e) {}
    });
    window.open = function(url, target, features) {
      console.log('window.open intercepted: ' + url);
      var overlay = document.createElement('div');
      overlay.style.cssText = 'position:fixed;top:0;left:0;width:100%;height:100%;z-index:99999;background:#fff;';
      var iframe = document.createElement('iframe');
      iframe.src = url;
      iframe.style.cssText = 'width:100%;height:100%;border:none;';
      overlay.appendChild(iframe);
      document.body.appendChild(overlay);
      window.ReactNativeWebView.postMessage(JSON.stringify({ event: 'open' }));
      return { closed: false, close: function() { try { document.body.removeChild(overlay); } catch(e) {} this.closed = true; } };
    };
  </script>
  <!-- Sin crossorigin: el CDN de Paymentez no envia Access-Control-Allow-Origin y el SDK queda bloqueado -->
  <script src="https://code.jquery.com/jquery-3.5.0.min.js"></script>
  <script src="https://cdn.paymentez.com/ccapi/sdk/payment_checkout_3.0.0.min.js"></script>
  <style>
    * { box-sizing: border-box; margin: 0; padding: 0; }
    body, html { width: 100%; height: 100%; background: #fff; }
    #loading { position: fixed; top:0;left:0;width:100%;height:100%; display:flex; flex-direction:column; align-items:center; justify-content:center; background:#fff; z-index:10; }
    .spinner { border:4px solid rgba(0,0,0,.1); width:36px; height:36px; border-radius:50%; border-left-color:#06b6d4; animation:spin 1s linear infinite; margin-bottom:12px; }
    @keyframes spin { 0%{transform:rotate(0deg);} 100%{transform:rotate(360deg);} }
    .loading-text { color:#666; font-size:14px; font-family:-apple-system,sans-serif; }
    iframe { border:none !important; }
  </style>
</head>
<body>
  <div id="loading"><div class="spinner"></div><div class="loading-text">Cargando pasarela de pago...</div></div>
  <script>
    function hideLoading() { var el=document.getElementById('loading'); if(el) el.style.display='none'; }
    function reportError(message) {
      hideLoading();
      try { window.ReactNativeWebView.postMessage(JSON.stringify({ event: 'error', message: message })); } catch(e) {}
    }
    var sdkAttempts = 0;
    var maxSdkAttempts = 40;
    function initCheckout() {
      if (typeof PaymentCheckout === 'undefined' || typeof $ === 'undefined') {
        sdkAttempts++;
        if (sdkAttempts >= maxSdkAttempts) {
          reportError('No se pudo cargar el SDK de pagos. Verifica tu conexion e intenta de nuevo.');
          return;
        }
        setTimeout(initCheckout, 300);
        return;
      }
      try {
        console.log('SDK ready');
        hideLoading();
        var pc = new PaymentCheckout.modal({
          env_mode: ${safeEnvMode},
          onOpen: function() { console.log('onOpen'); hideLoading(); window.ReactNativeWebView.postMessage(JSON.stringify({ event: 'open' })); },
          onClose: function() { console.log('onClose'); window.ReactNativeWebView.postMessage(JSON.stringify({ event: 'close' })); },
          onResponse: function(r) { console.log('onResponse'); window.ReactNativeWebView.postMessage(JSON.stringify({ event: 'response', data: r })); }
        });
        pc.open({ reference: ${safeReference} });
        console.log('open() called');
      } catch(err) {
        console.error('InitError: ' + (err.message || String(err)));
        reportError(err.message || 'Error checkout');
      }
    }
    if (document.readyState === 'complete' || document.readyState === 'interactive') { setTimeout(initCheckout, 150); }
    else { document.addEventListener('DOMContentLoaded', function() { setTimeout(initCheckout, 150); }); }
  </script>
</body>
</html>`;

  return {
    statusCode: 200,
    headers: {
      "Content-Type": "text/html; charset=utf-8",
      "Access-Control-Allow-Origin": "*",
      "Cache-Control": "no-store",
    },
    body: html,
  };
}

/**
 * Reintento de pago sobre una cita cancelada por fallo de pago previo.
 * Valida atómicamente que el slot sigue disponible antes de cobrar.
 * POST /api/payments/retry
 */
export async function retryNuveiPayment(
  event: APIGatewayProxyEventV2,
): Promise<APIGatewayProxyResult> {
  console.log("🔄 [PAYMENTS] Iniciando reintento de pago...");

  const authResult = await requireAuth(event);
  if ("statusCode" in authResult) return authResult;
  const authContext = authResult as AuthContext;

  const prisma = getPrismaClient();

  try {
    let body;
    try {
      body = typeof event.body === "string" ? JSON.parse(event.body) : event.body;
    } catch (e) {
      return errorResponse("Invalid JSON body", 400);
    }

    if (!body || !body.appointmentId || !body.cardToken) {
      return errorResponse("Los campos appointmentId y cardToken son requeridos", 400);
    }

    const cardType = (body.cardType || "credit").toLowerCase();
    if (cardType !== "credit" && cardType !== "debit") {
      return errorResponse("El tipo de tarjeta debe ser 'credit' o 'debit'", 400);
    }

    // Buscar la cita original (debe estar CANCELLED con al menos un pago FAILED)
    const originalAppointment = await prisma.appointments.findUnique({
      where: { id: body.appointmentId },
      include: {
        patients: { include: { users: true } },
        providers: {
          include: {
            service_categories: { select: { slug: true } },
          },
        },
        provider_branches: true,
      },
    });

    if (!originalAppointment) return notFoundResponse("Cita no encontrada");

    // Seguridad: solo el dueño puede reintentar
    if (originalAppointment.patients?.user_id !== authContext.user.id) {
      return errorResponse("No tienes permiso para reintentar este pago", 403);
    }

    // La cita debe estar CANCELLED (liberada por fallo de pago)
    if (originalAppointment.status !== "CANCELLED") {
      return errorResponse(
        `No se puede reintentar el pago de una cita en estado: ${originalAppointment.status}`,
        400,
      );
    }

    // Verificar que el motivo de cancelación fue un pago fallido (no una cancelación manual)
    const failedPayment = await prisma.payments.findFirst({
      where: { appointment_id: originalAppointment.id, status: "FAILED" },
    });
    if (!failedPayment) {
      return errorResponse("Esta cita no puede ser reintentada (no hay pago fallido registrado)", 400);
    }

    // --- VERIFICACIÓN ATÓMICA DE DISPONIBILIDAD DEL SLOT ---
    const scheduledFor = originalAppointment.scheduled_for;
    if (!scheduledFor) {
      return errorResponse("La cita original no tiene fecha registrada", 400);
    }

    // Validar que el slot no esté en el pasado
    if (scheduledFor < new Date()) {
      return errorResponse("No se puede reintentar: la fecha de la cita ya pasó", 400);
    }

    const conflict = await prisma.appointments.findFirst({
      where: {
        provider_id: originalAppointment.provider_id,
        scheduled_for: scheduledFor,
        status: { in: ["PENDING", "CONFIRMED", "COMPLETED", "PENDING_PAYMENT", "PROCESSING"] },
      },
    });

    if (conflict) {
      console.warn(`⚠️ [RETRY] Slot ocupado por cita ${conflict.id} al reintentar pago de cita ${originalAppointment.id}`);
      return errorResponse(
        "Lo sentimos, este horario ya fue reservado por otra persona. Por favor selecciona un nuevo horario.",
        409,
      );
    }

    // Obtener comisiones
    let settings = await prisma.admin_settings.findUnique({ where: { id: 1 } });
    if (!settings) settings = await prisma.admin_settings.create({ data: { id: 1 } });

    const costDecimal = Number(originalAppointment.cost);
    if (isNaN(costDecimal) || costDecimal <= 0) {
      return errorResponse(`El costo de la consulta ($${costDecimal}) no es válido.`, 400);
    }

    const commissionPercent = resolveCommissionPercent(originalAppointment, settings);

    const platformFee = Number((costDecimal * (commissionPercent / 100)).toFixed(2));
    const providerAmount = Number((costDecimal - platformFee).toFixed(2));

    let gatewayFee = 0;
    if (cardType === "credit") {
      gatewayFee = Number((costDecimal * 0.06345 + 0.046).toFixed(2));
    } else {
      gatewayFee = Number((costDecimal * 0.02875 + 0.046).toFixed(2));
    }

    const clientTransactionId = generateClientTransactionId();
    const doctorName = originalAppointment.providers?.commercial_name || "Doctor";
    const branchName = originalAppointment.provider_branches?.name || "Consultorio";
    const description = `Consulta - ${doctorName} (${branchName})`;

    // Crear NUEVA cita para el mismo slot en estado PROCESSING (lock inmediato)
    // La cita original cancelada queda en el historial para auditoría
    // Igual que en el alta normal: el indice unico parcial es quien impide que
    // dos reintentos simultaneos se queden con el mismo slot.
    const newAppointmentId = randomUUID();
    let newAppointment;
    try {
      newAppointment = await prisma.appointments.create({
      data: {
        id: newAppointmentId,
        patient_id: originalAppointment.patient_id,
        provider_id: originalAppointment.provider_id,
        branch_id: originalAppointment.branch_id,
        clinic_id: originalAppointment.clinic_id,
        specialty_id: originalAppointment.specialty_id,
        scheduled_for: scheduledFor,
        status: "PROCESSING",
        reason: originalAppointment.reason,
        reception_notes: originalAppointment.reception_notes,
        payment_method: originalAppointment.payment_method,
        is_paid: false,
        cost: costDecimal,
      },
      });
    } catch (createError: any) {
      if (createError?.code === "P2002") {
        console.warn(
          `⚠️ [RETRY] El slot ${scheduledFor.toISOString()} fue tomado por otra reserva mientras se reintentaba el pago.`,
        );
        return errorResponse(
          "Lo sentimos, este horario ya no está disponible. Por favor selecciona otro.",
          409,
        );
      }
      throw createError;
    }

    console.log(`🆕 [RETRY] Nueva cita creada: ${newAppointmentId} en PROCESSING para slot ${scheduledFor.toISOString()}`);

    // Registrar pago como PENDING
    const paymentId = randomUUID();
    const payment = await prisma.payments.create({
      data: {
        id: paymentId,
        appointment_id: newAppointmentId,
        amount_total: costDecimal,
        provider_amount: providerAmount,
        platform_fee: platformFee,
        gateway_fee: gatewayFee,
        status: "PENDING",
        payment_source: "NUVEI",
        payment_method: cardType.toUpperCase(),
        external_transaction_id: clientTransactionId,
        clinic_id: originalAppointment.clinic_id || null,
      },
    });

    // Calcular IVA 15%
    const vat = Number((costDecimal * 0.15 / 1.15).toFixed(2));
    const taxableAmount = Number((costDecimal - vat).toFixed(2));

    // Llamar a Nuvei
    const nuveiResult = await nuveiService.debitWithToken({
      cardToken: body.cardToken,
      userId: authContext.user.id,
      userEmail: originalAppointment.patients?.users?.email || authContext.user.email || "paciente@docalink.com",
      userPhone: body.userPhone || undefined,
      amount: costDecimal,
      description,
      devReference: clientTransactionId,
      vat,
      taxableAmount,
    });

    console.log("📡 [NUVEI RETRY] Respuesta:", JSON.stringify(nuveiResult));

    const status = nuveiResult?.transaction?.status || "";
    const statusDetail = Number(nuveiResult?.transaction?.status_detail);
    const transactionId = nuveiResult?.transaction?.id;
    const authorizationCode = nuveiResult?.transaction?.authorization_code;

    if (status === "success" && statusDetail === 3) {
      await prisma.payments.update({
        where: { id: payment.id },
        data: {
          status: "PAID",
          external_transaction_id: transactionId, // Guardar el ID de transacción real de Nuvei
        },
      });
      await prisma.appointments.update({
        where: { id: newAppointmentId },
        data: { status: "CONFIRMED", is_paid: true },
      });

      sendPaymentConfirmationEmailHelper(
        newAppointmentId,
        costDecimal,
        transactionId || "N/A",
        authorizationCode || "AUT-N/A",
      ).catch(err => console.error("❌ [RETRY] Error enviando email de confirmación:", err));

      // Crear payout
      const payoutId = randomUUID();
      const isClinicAppointment = !!newAppointment.clinic_id;
      await prisma.payouts.create({
        data: {
          id: payoutId,
          provider_id: isClinicAppointment ? newAppointment.clinic_id : newAppointment.provider_id,
          total_amount: providerAmount,
          currency: "USD",
          status: "pending",
          payout_type: isClinicAppointment ? PAYOUT_TYPE_CLINIC : PAYOUT_TYPE_DOCTOR,
          payments: { connect: { id: payment.id } },
        },
      });

      console.log(`✅ [RETRY] Reintento exitoso. Nueva cita: ${newAppointmentId}, Transacción: ${transactionId}`);

      return successResponse({
        status: "success",
        appointmentId: newAppointmentId,
        transactionId,
        authorizationCode,
        amount: costDecimal,
      });
    } else {
      // Fallo en reintento: liberar la nueva cita también
      await prisma.payments.update({ where: { id: payment.id }, data: { status: "FAILED" } });
      await prisma.appointments.update({
        where: { id: newAppointmentId },
        data: { status: "CANCELLED" },
      });

      console.warn(`❌ [RETRY] Pago fallido. Status: ${status}, Detail: ${statusDetail} — nueva cita ${newAppointmentId} cancelada.`);
      return errorResponse(
        nuveiResult?.transaction?.message || "La transacción fue rechazada. Por favor verifica tus fondos o intenta con otra tarjeta.",
        400,
      );
    }

  } catch (error: any) {
    let detailedError = error.message;
    if (error.response?.data) detailedError = JSON.stringify(error.response.data);
    console.error(`❌ Error en retryNuveiPayment:`, detailedError);
    logger.error("Retry payment processing failed", error);
    return internalErrorResponse("No se pudo procesar el reintento de pago. Por favor intenta de nuevo.");
  }
}
