import { APIGatewayProxyEventV2, APIGatewayProxyResult } from 'aws-lambda';
import { randomUUID } from 'crypto';
import { ECUADOR_TZ, formatEcuadorTime } from '../shared/ecuador-time';
import { getPrismaClient } from '../shared/prisma';
import { successResponse, errorResponse, internalErrorResponse, paginatedResponse } from '../shared/response';
import { logger } from '../shared/logger';
import { isBase64Image, uploadReceiptToCloudinary } from '../shared/cloudinary';
import { CARD_METHODS, CHARGED_PAYMENT_STATUSES, DIRECT_PAYMENT_SOURCES, PAYOUT_TYPE_CLINIC, PAYOUT_TYPE_DOCTOR } from '../shared/constants';

function normalizePaymentStatus(status?: string | null, paidAt?: Date | null): 'pending' | 'paid' {
  if (paidAt) return 'paid';
  if (status === 'paid' || status === 'PAID_OUT') return 'paid';
  return 'pending';
}

/**
 * Lógica compartida para listar pagos con tarjeta de un proveedor independiente
 * (no-clínica), filtrado por la categoría real del proveedor (service_categories.slug).
 * Usada por getDoctorPayments (categorySlug: "doctor") y getAestheticPayments
 * (categorySlug: "aesthetic") — antes ambos tipos de proveedor quedaban mezclados
 * bajo "pagos a médicos" porque solo se filtraba por clinic_id: null.
 */
async function getProviderPaymentsByCategory(
  event: APIGatewayProxyEventV2,
  categorySlug: string,
  logLabel: string,
): Promise<APIGatewayProxyResult> {
  const prisma = getPrismaClient();
  const queryParams = event.queryStringParameters || {};
  const page = parseInt(queryParams.page || '1', 10);
  const limit = parseInt(queryParams.limit || '20', 10);
  const offset = (page - 1) * limit;

  try {
    const where = {
      payment_source: { in: DIRECT_PAYMENT_SOURCES },
      payment_method: { in: CARD_METHODS },
      clinic_id: null,
      appointments: {
        clinic_id: null,
        providers: {
          service_categories: { slug: categorySlug },
        },
      },
      status: { notIn: ['REFUNDED', 'refunded', 'FAILED', 'failed'] },
      OR: [
        { paid_at: { not: null } },
        { status: { in: CHARGED_PAYMENT_STATUSES } },
      ],
    };

    const [payments, total] = await Promise.all([
      prisma.payments.findMany({
        where,
        include: {
          payouts: { select: { status: true, paid_at: true, receipt_url: true } },
          appointments: {
            include: {
              patients: {
                select: {
                  id: true,
                  users: {
                    select: {
                      email: true,
                    },
                  },
                },
              },
              providers: {
                select: {
                  id: true,
                  commercial_name: true,
                  user_id: true,
                },
              },
            },
          },
        },
        orderBy: { created_at: 'desc' },
        skip: offset,
        take: limit,
      }),
      prisma.payments.count({ where }),
    ]);

    // Fetch bank accounts
    const providerUserIds = payments
      .map((p) => p.appointments?.providers?.user_id)
      .filter((id): id is string => !!id);

    const bankAccounts = providerUserIds.length > 0
      ? await prisma.doctor_bank_accounts.findMany({
          where: { user_id: { in: providerUserIds } },
        })
      : [];
    const bankAccountMap = new Map(bankAccounts.map((b) => [b.user_id, b]));

    // Mapear a formato del frontend
    const mappedPayments = payments.map((payment) => {
      const providerUser = payment.appointments?.providers?.user_id;
      const bank = providerUser ? bankAccountMap.get(providerUser) : null;

      return {
        id: payment.id,
        appointmentId: payment.appointment_id,
        patientName: payment.appointments?.patients?.users?.email || 'Paciente',
        date: payment.appointments?.scheduled_for?.toISOString() || payment.created_at?.toISOString(),
        amount: Number(payment.amount_total || 0),
        commission: Number(payment.platform_fee || 0),
        gatewayFee: Number(payment.gateway_fee || 0),
        netAmount: Number(payment.provider_amount || 0),
        status: payment.payouts?.status === 'paid' ? 'paid' : 'pending',
        payoutDate: payment.payouts?.paid_at?.toISOString() ?? null,
        receiptUrl: payment.payouts?.receipt_url ?? null,
        paymentMethod: payment.payment_method || 'card',
        createdAt: payment.created_at?.toISOString(),
        source: 'admin',
        providerId: payment.appointments?.provider_id,
        providerName: payment.appointments?.providers?.commercial_name,
        doctorBankAccount: bank ? {
          bankName: bank.bank_name,
          accountNumber: bank.account_number,
          accountType: bank.account_type,
          accountHolder: bank.account_holder,
          identificationNumber: bank.identification_number || undefined,
          email: bank.email || undefined,
        } : undefined,
      };
    });

    console.log(`✅ [ADMIN] ${mappedPayments.length} ${logLabel} obtenidos (página ${page}, total: ${total})`);
    return paginatedResponse(mappedPayments, total, page, limit);
  } catch (error: any) {
    console.error(`❌ [ADMIN] Error al obtener ${logLabel}:`, error.message);
    logger.error(`Error getting ${logLabel}`, error);
    return internalErrorResponse(`Failed to get ${logLabel}`);
  }
}

/**
 * GET /api/admin/payments/doctors
 * Obtener pagos pendientes a médicos independientes
 */
export async function getDoctorPayments(event: APIGatewayProxyEventV2): Promise<APIGatewayProxyResult> {
  console.log('✅ [ADMIN] GET /api/admin/payments/doctors - Obteniendo pagos a médicos');
  return getProviderPaymentsByCategory(event, 'doctor', 'pagos a médicos');
}

/**
 * GET /api/admin/payments/aesthetic
 * Obtener pagos pendientes a centros estéticos independientes
 */
export async function getAestheticPayments(event: APIGatewayProxyEventV2): Promise<APIGatewayProxyResult> {
  console.log('✅ [ADMIN] GET /api/admin/payments/aesthetic - Obteniendo pagos a centros estéticos');
  return getProviderPaymentsByCategory(event, 'aesthetic', 'pagos a centros estéticos');
}

/**
 * GET /api/admin/payments/clinics
 * Obtener pagos pendientes a clínicas
 */
export async function getClinicPayments(event: APIGatewayProxyEventV2): Promise<APIGatewayProxyResult> {
  console.log('✅ [ADMIN] GET /api/admin/payments/clinics - Obteniendo pagos a clínicas');
  
  const prisma = getPrismaClient();
  const queryParams = event.queryStringParameters || {};
  const page = parseInt(queryParams.page || '1', 10);
  const limit = parseInt(queryParams.limit || '20', 10);
  const offset = (page - 1) * limit;

  try {
    const statusQuery = queryParams.status;
    const where: any = {
      payout_type: PAYOUT_TYPE_CLINIC,
    };
    if (statusQuery && statusQuery !== 'all') {
      where.status = statusQuery;
    }

    const [payouts, total] = await Promise.all([
      prisma.payouts.findMany({
        where,
        include: {
          payments: {
            include: {
              appointments: {
                include: {
                  patients: {
                    select: {
                      users: {
                        select: {
                          email: true,
                        },
                      },
                    },
                  },
                },
              },
            },
          },
          clinic_payment_distributions: true,
        },
        orderBy: { created_at: 'desc' },
        skip: offset,
        take: limit,
      }),
      prisma.payouts.count({ where }),
    ]);

    // Obtener clínicas para mapear nombres y cuentas bancarias
    const clinicIds = payouts.map(p => p.provider_id).filter((id): id is string => id !== null);
    const clinics = await prisma.clinics.findMany({
      where: { id: { in: clinicIds } },
      select: { id: true, name: true, bank_account: true },
    });
    
    const clinicMap = new Map(clinics.map(c => [c.id, { name: c.name, bankAccount: c.bank_account }]));

    // Mapear a formato del frontend
    const mappedPayouts = payouts.map((payout) => {
      const clinicData = payout.provider_id ? clinicMap.get(payout.provider_id) : null;
      const clinicName = clinicData?.name || 'Clínica';
      const clinicBankAccount = clinicData?.bankAccount || null;
      const totalAmount = payout.payments.reduce((sum: number, p) => sum + Number(p.amount_total || 0), 0);
      const appCommission = payout.payments.reduce((sum: number, p) => sum + Number(p.platform_fee || 0), 0);
      const gatewayFee = payout.payments.reduce((sum: number, p) => sum + Number(p.gateway_fee || 0), 0);
      const distributedAmount = payout.clinic_payment_distributions?.reduce(
        (sum: number, d) => sum + Number(d.amount), 
        0
      ) || 0;

      return {
        id: payout.id,
        clinicId: payout.provider_id,
        clinicName,
        totalAmount,
        appCommission,
        gatewayFee,
        netAmount: Number(payout.total_amount || 0),
        status: payout.status || 'pending',
        paymentDate: payout.paid_at?.toISOString() || null,
        createdAt: payout.created_at?.toISOString(),
        appointments: payout.payments.map((p) => ({
          id: p.appointment_id,
          doctorId: p.appointments?.provider_id,
          doctorName: 'Doctor', // TODO: Obtener nombre del médico
          patientName: p.appointments?.patients?.users?.email || 'Paciente',
          amount: Number(p.amount_total || 0),
          gatewayFee: Number(p.gateway_fee || 0),
          date: p.appointments?.scheduled_for?.toISOString() || p.created_at?.toISOString(),
        })),
        isDistributed: distributedAmount > 0,
        distributedAmount,
        remainingAmount: Number(payout.total_amount || 0) - distributedAmount,
        clinicBankAccount: clinicBankAccount ? {
          bankName: (clinicBankAccount as any).bankName,
          accountNumber: (clinicBankAccount as any).accountNumber,
          accountType: (clinicBankAccount as any).accountType,
          accountHolder: (clinicBankAccount as any).accountHolder,
          identificationNumber: (clinicBankAccount as any).identificationNumber || undefined,
          email: (clinicBankAccount as any).email || undefined,
        } : null,
      };
    });

    console.log(`✅ [ADMIN] ${mappedPayouts.length} pagos a clínicas obtenidos (página ${page}, total: ${total})`);
    return paginatedResponse(mappedPayouts, total, page, limit);
  } catch (error: any) {
    console.error('❌ [ADMIN] Error al obtener pagos a clínicas:', error.message);
    logger.error('Error getting clinic payments', error);
    return internalErrorResponse('Failed to get clinic payments');
  }
}

/**
 * POST /api/admin/payments/doctors/:doctorId/mark-paid
 * Marcar pagos a médico como pagados
 */
export async function markDoctorPaymentsPaid(event: APIGatewayProxyEventV2): Promise<APIGatewayProxyResult> {
  console.log('✅ [ADMIN] POST /api/admin/payments/doctors/:doctorId/mark-paid');
  
  const prisma = getPrismaClient();

  try {
    const body = JSON.parse(event.body || '{}');
    const { paymentIds, receiptImage } = body;

    if (!paymentIds || !Array.isArray(paymentIds) || paymentIds.length === 0) {
      return errorResponse('paymentIds es requerido y debe ser un array', 400);
    }

    const pathParts = event.requestContext.http.path.split('/');
    const pathProviderId = pathParts[pathParts.length - 2];

    const eligible = await prisma.payments.findMany({
      where: {
        id: { in: paymentIds },
        payout_id: null,
        status: { notIn: ['REFUNDED', 'refunded', 'FAILED', 'failed', 'REFUND_REQUESTED'] },
        OR: [
          { paid_at: { not: null } },
          { status: { in: CHARGED_PAYMENT_STATUSES } },
        ],
      },
      select: {
        id: true,
        provider_amount: true,
        created_at: true,
        appointments: { select: { provider_id: true } },
      },
    });

    if (eligible.length === 0) {
      return errorResponse('Ninguno de los pagos seleccionados es elegible: ya fueron pagados al proveedor, no están cobrados o fueron reembolsados', 400);
    }

    const providerIds = new Set(eligible.map((p) => p.appointments?.provider_id));
    if (providerIds.size !== 1) {
      return errorResponse('Todos los pagos deben pertenecer al mismo proveedor', 400);
    }
    const providerId = eligible[0].appointments?.provider_id;
    if (!providerId) {
      return errorResponse('No se pudo determinar el proveedor de los pagos', 400);
    }
    if (pathProviderId && pathProviderId !== providerId) {
      return errorResponse('Los pagos no pertenecen al proveedor indicado', 400);
    }

    if (!receiptImage || typeof receiptImage !== 'string' || !isBase64Image(receiptImage)) {
      return errorResponse('Debes adjuntar el comprobante de pago (imagen).', 400);
    }

    const totalAmount = eligible.reduce((sum, p) => sum + Number(p.provider_amount || 0), 0);
    const createdTimes = eligible
      .map((p) => p.created_at?.getTime())
      .filter((t): t is number => typeof t === 'number');
    const periodStart = createdTimes.length ? new Date(Math.min(...createdTimes)) : null;
    const periodEnd = createdTimes.length ? new Date(Math.max(...createdTimes)) : null;
    const payoutId = randomUUID();

    let receiptUrl: string;
    try {
      receiptUrl = await uploadReceiptToCloudinary(receiptImage);
    } catch (uploadError: any) {
      console.error('❌ [ADMIN] Error al subir comprobante:', uploadError.message);
      logger.error('Error uploading payout receipt', uploadError);
      return errorResponse('No se pudo subir el comprobante. Intenta de nuevo.', 500);
    }

    await prisma.$transaction(async (tx) => {
      await tx.payouts.create({
        data: {
          id: payoutId,
          provider_id: providerId,
          total_amount: totalAmount,
          payout_type: PAYOUT_TYPE_DOCTOR,
          status: 'paid',
          paid_at: new Date(),
          period_start: periodStart,
          period_end: periodEnd,
          receipt_url: receiptUrl,
        },
      });
      await tx.payments.updateMany({
        where: { id: { in: eligible.map((p) => p.id) } },
        data: { payout_id: payoutId },
      });
    });

    console.log(`✅ [ADMIN] ${eligible.length} pagos asociados al payout ${payoutId}`);
    return successResponse({
      paidCount: eligible.length,
      totalAmount,
      payoutId,
      receiptUrl,
    });
  } catch (error: any) {
    console.error('❌ [ADMIN] Error al marcar pagos como pagados:', error.message);
    logger.error('Error marking doctor payments as paid', error);
    return internalErrorResponse('Failed to mark payments as paid');
  }
}

/**
 * POST /api/admin/payments/clinics/:clinicPaymentId/mark-paid
 * Marcar pago a clínica como pagado
 */
export async function markClinicPaymentPaid(event: APIGatewayProxyEventV2): Promise<APIGatewayProxyResult> {
  console.log('✅ [ADMIN] POST /api/admin/payments/clinics/:clinicPaymentId/mark-paid');
  
  const prisma = getPrismaClient();

  try {
    const pathParts = event.requestContext.http.path.split('/');
    const clinicPaymentId = pathParts[pathParts.length - 2];

    if (!clinicPaymentId) {
      return errorResponse('clinicPaymentId es requerido', 400);
    }

    // Actualizar payout a 'paid'
    const payout = await prisma.payouts.update({
      where: { id: clinicPaymentId },
      data: {
        status: 'paid',
        paid_at: new Date(),
      },
    });

    // Actualizar payments relacionados
    await prisma.payments.updateMany({
      where: { payout_id: clinicPaymentId },
      data: {
        status: 'paid',
        paid_at: new Date(),
      },
    });

    console.log(`✅ [ADMIN] Pago a clínica ${clinicPaymentId} marcado como pagado`);
    return successResponse({
      id: payout.id,
      status: payout.status,
      paymentDate: payout.paid_at?.toISOString(),
    });
  } catch (error: any) {
    console.error('❌ [ADMIN] Error al marcar pago a clínica como pagado:', error.message);
    logger.error('Error marking clinic payment as paid', error);
    return internalErrorResponse('Failed to mark clinic payment as paid');
  }
}

/**
 * GET /api/admin/payments/history
 * Obtener historial de pagos realizados
 */
export async function getPaymentHistory(event: APIGatewayProxyEventV2): Promise<APIGatewayProxyResult> {
  console.log('✅ [ADMIN] GET /api/admin/payments/history - Obteniendo historial');
  
  const prisma = getPrismaClient();

  try {
    // Historial contable: incluir cobros directos admin + PayPhone.
    // Este endpoint retorna datos agregados, no una tabla paginada individual.
    // Se mantiene sin paginación de lista porque combina dos fuentes (doctors + clinics).
    const doctorWhere = {
      payment_source: { in: DIRECT_PAYMENT_SOURCES },
      status: { notIn: ['REFUNDED', 'refunded', 'FAILED', 'failed'] },
      OR: [
        { paid_at: { not: null } },
        { status: { in: CHARGED_PAYMENT_STATUSES } },
      ],
    };

    const doctorPayments = await prisma.payments.findMany({
      where: doctorWhere,
      include: {
        appointments: {
          include: {
            patients: {
              select: {
                users: {
                  select: {
                    email: true,
                  },
                },
              },
            },
          },
        },
      },
      orderBy: { paid_at: 'desc' },
    });

    // Obtener pagos a clínicas pagados
    const clinicWhere = {
      payout_type: PAYOUT_TYPE_CLINIC,
      status: 'paid',
    };

    const clinicPayments = await prisma.payouts.findMany({
      where: clinicWhere,
      orderBy: { paid_at: 'desc' },
    });

    // Obtener nombres de clínicas
    const clinicIds = clinicPayments.map(p => p.provider_id).filter((id): id is string => id !== null);
    const clinics = await prisma.clinics.findMany({
      where: { id: { in: clinicIds } },
      select: { id: true, name: true },
    });
    const clinicMap = new Map(clinics.map(c => [c.id, c.name]));

    const mappedDoctorPayments = doctorPayments.map((p) => ({
      id: p.id,
      patientName: p.appointments?.patients?.users?.email || 'Paciente',
      amount: Number(p.provider_amount || 0),
      paymentDate: p.paid_at?.toISOString(),
      status: normalizePaymentStatus(p.status, p.paid_at),
    }));

    const mappedClinicPayments = clinicPayments.map((p) => ({
      id: p.id,
      clinicName: p.provider_id ? clinicMap.get(p.provider_id) || 'Clínica' : 'Clínica',
      netAmount: Number(p.total_amount || 0),
      paymentDate: p.paid_at?.toISOString(),
      status: p.status,
    }));

    console.log(`✅ [ADMIN] Historial obtenido: ${mappedDoctorPayments.length} médicos, ${mappedClinicPayments.length} clínicas`);
    return successResponse({
      doctorPayments: mappedDoctorPayments,
      clinicPayments: mappedClinicPayments,
    });
  } catch (error: any) {
    console.error('❌ [ADMIN] Error al obtener historial:', error.message);
    logger.error('Error getting payment history', error);
    return internalErrorResponse('Failed to get payment history');
  }
}

/**
 * GET /api/admin/payments/transactions
 * Obtiene el historial de transacciones para auditoría de Docalink/Nuvei
 */
export async function getTransactionHistory(event: APIGatewayProxyEventV2): Promise<APIGatewayProxyResult> {
  console.log('✅ [ADMIN] GET /api/admin/payments/transactions - Obteniendo auditoría de transacciones');
  const prisma = getPrismaClient();
  const queryParams = event.queryStringParameters || {};
  const page = parseInt(queryParams.page || '1', 10);
  const limit = parseInt(queryParams.limit || '10', 10);
  const search = queryParams.search || '';
  const offset = (page - 1) * limit;

  try {
    const where: any = {};

    if (search) {
      const isUuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(search.trim());
      const conditions: any[] = [
        { external_transaction_id: { contains: search, mode: 'insensitive' } },
        {
          appointments: {
            patients: {
              OR: [
                { full_name: { contains: search, mode: 'insensitive' } },
                { identification: { contains: search, mode: 'insensitive' } },
              ],
            },
          },
        },
        {
          appointments: {
            providers: {
              OR: [
                { commercial_name: { contains: search, mode: 'insensitive' } },
                {
                  users: {
                    email: { contains: search, mode: 'insensitive' },
                  },
                },
              ],
            },
          },
        },
      ];
      if (isUuid) {
        conditions.push({ id: search.trim() });
      }
      where.OR = conditions;
    }

    const [transactions, total] = await Promise.all([
      prisma.payments.findMany({
        where,
        include: {
          appointments: {
            include: {
              patients: true,
              providers: {
                include: {
                  users: true,
                },
              },
              specialties: true,
            },
          },
        },
        orderBy: {
          created_at: 'desc',
        },
        skip: offset,
        take: limit,
      }),
      prisma.payments.count({ where }),
    ]);

    const mappedTransactions = transactions.map((p) => {
      // Obtener nombre del médico
      let doctorName = p.appointments?.providers?.commercial_name || 'Médico';
      if (p.appointments?.providers?.users) {
        const u = p.appointments.providers.users;
        if (doctorName === 'Médico') {
          doctorName = u.email ? u.email.split('@')[0] : 'Médico';
        }
      }

      return {
        id: p.id,
        externalTransactionId: p.external_transaction_id || 'N/A',
        status: p.status || 'PENDING',
        createdAt: p.created_at?.toISOString(),
        paidAt: p.paid_at?.toISOString() || null,
        amount: Number(p.amount_total || 0),
        paymentMethod: p.payment_method || 'CARD',
        paymentSource: p.payment_source || 'NUVEI',
        patient: {
          name: p.appointments?.patients?.full_name || 'Paciente',
          identification: p.appointments?.patients?.identification || 'N/A',
        },
        doctor: {
          name: doctorName,
          specialty: p.appointments?.specialties?.name || 'N/A',
        },
        appointment: {
          date: p.appointments?.scheduled_for?.toISOString() || null,
          reason: p.appointments?.reason || '',
        },
      };
    });

    return successResponse({
      data: mappedTransactions,
      pagination: {
        total,
        page,
        limit,
        totalPages: Math.ceil(total / limit),
      },
    });
  } catch (error: any) {
    console.error('❌ [ADMIN] Error al obtener auditoría de transacciones:', error.message);
    return internalErrorResponse('Failed to get transaction audit log');
  }
}

/**
 * GET /api/admin/payments/refund-requests
 * Obtener solicitudes de reembolso pendientes (REFUND_REQUESTED)
 */
export async function getRefundRequests(event: APIGatewayProxyEventV2): Promise<APIGatewayProxyResult> {
  console.log('✅ [ADMIN] GET /api/admin/payments/refund-requests');
  const prisma = getPrismaClient();

  try {
    const refundRequests = await prisma.payments.findMany({
      where: {
        status: 'REFUND_REQUESTED',
      },
      include: {
        appointments: {
          include: {
            patients: true,
            providers: {
              include: {
                users: true,
              },
            },
            specialties: true,
          },
        },
      },
      orderBy: {
        created_at: 'desc',
      },
    });

    const mapped = refundRequests.map((p) => {
      let doctorName = p.appointments?.providers?.commercial_name || 'Médico';
      if (p.appointments?.providers?.users) {
        const u = p.appointments.providers.users;
        if (doctorName === 'Médico') {
          doctorName = u.email ? u.email.split('@')[0] : 'Médico';
        }
      }

      return {
        id: p.id,
        appointmentId: p.appointment_id,
        externalTransactionId: p.external_transaction_id || 'N/A',
        amount: Number(p.amount_total || 0),
        createdAt: p.created_at?.toISOString(),
        patient: {
          name: p.appointments?.patients?.full_name || 'Paciente',
          identification: p.appointments?.patients?.identification || 'N/A',
        },
        doctor: {
          name: doctorName,
          specialty: p.appointments?.specialties?.name || 'N/A',
        },
        reason: p.appointments?.reason || 'Cancelado por el paciente',
      };
    });

    return successResponse(mapped);
  } catch (error: any) {
    console.error('❌ [ADMIN] Error al obtener solicitudes de reembolso:', error.message);
    return internalErrorResponse('Failed to get refund requests');
  }
}

/**
 * POST /api/admin/payments/refund-requests/:paymentId/approve
 * Aprobar reembolso llamando a Nuvei
 */
export async function approveRefund(event: APIGatewayProxyEventV2): Promise<APIGatewayProxyResult> {
  console.log('✅ [ADMIN] POST /api/admin/payments/refund-requests/:paymentId/approve');
  const prisma = getPrismaClient();

  try {
    const pathParts = event.requestContext.http.path.split('/');
    // Formato de ruta esperado: /api/admin/payments/refund-requests/{id}/approve
    // Si la ruta termina en /approve, el ID del pago es el penúltimo segmento
    const paymentId = pathParts[pathParts.length - 2];

    if (!paymentId) {
      return errorResponse('paymentId es requerido', 400);
    }

    const payment = await prisma.payments.findUnique({
      where: { id: paymentId },
      include: {
        appointments: {
          include: {
            patients: { include: { users: { select: { email: true } } } },
            providers: {
              include: {
                service_categories: { select: { slug: true } },
              },
            },
            clinics: true,
          },
        },
      },
    });

    if (!payment) {
      return errorResponse('Pago no encontrado', 404);
    }

    if (payment.status !== 'REFUND_REQUESTED') {
      return errorResponse('El pago no está en estado de solicitud de reembolso', 400);
    }

    if (!payment.external_transaction_id) {
      return errorResponse('ID de transacción externa no disponible para el reembolso', 400);
    }

    console.log(`📡 [ADMIN-REFUND] Iniciando reembolso en Nuvei para trans: ${payment.external_transaction_id}`);
    const { nuveiService } = await import('../payments/nuvei.service');

    const refundResult = await nuveiService.refund({
      transactionId: payment.external_transaction_id,
      amount: Number(payment.amount_total) || undefined,
    });

    console.log("📡 [ADMIN-REFUND] Respuesta de Nuvei:", JSON.stringify(refundResult));

    if (refundResult?.transaction?.status === 'error' || refundResult?.error) {
      console.error('❌ [ADMIN-REFUND] Falló el reembolso en Nuvei:', refundResult);
      return errorResponse(`Error en pasarela Nuvei: ${refundResult?.transaction?.message || refundResult?.error?.message || 'Error desconocido'}`, 400);
    }

    // Actualizar estado del pago a REFUNDED en la base de datos
    await prisma.payments.update({
      where: { id: payment.id },
      data: {
        status: 'REFUNDED',
      },
    });

    // Cancelar el payout asociado si existe
    if (payment.payout_id) {
      const linkedPayout = await prisma.payouts.findUnique({
        where: { id: payment.payout_id },
        select: { payout_type: true },
      });
      if (linkedPayout?.payout_type === PAYOUT_TYPE_DOCTOR) {
        console.warn(`⚠️ [ADMIN-REFUND] El pago ${payment.id} pertenece al payout de médico ${payment.payout_id}; no se cancela el payout (agrupa varios pagos). Requiere ajuste manual.`);
      } else {
        await prisma.payouts.update({
          where: { id: payment.payout_id },
          data: {
            status: 'cancelled',
          },
        }).catch((err: any) => console.error('❌ [ADMIN-REFUND] Error al cancelar payout:', err.message));
      }
    }

    // Enviar correo de reembolso completado (asíncrono)
    const aptPatient = payment.appointments?.patients;
    if (aptPatient?.users?.email) {
      const { sendEmail } = await import('../shared/email-adapter');
      const { generateRefundCompletedEmail } = await import('../shared/email');
      const scheduledDate = payment.appointments?.scheduled_for ? new Date(payment.appointments.scheduled_for) : new Date();
      const dateStr = scheduledDate.toLocaleDateString("es-EC", { timeZone: ECUADOR_TZ, year: "numeric", month: "long", day: "numeric" });
      const timeStr = formatEcuadorTime(scheduledDate);

      sendEmail({
        to: aptPatient.users.email,
        subject: "Confirmación de Reembolso - DOCALINK",
        html: generateRefundCompletedEmail({
          patientName: aptPatient.full_name || "Paciente",
          doctorName: payment.appointments?.providers?.commercial_name || "Médico",
          clinicName: payment.appointments?.clinics?.name || "Docalink",
          date: dateStr,
          time: timeStr,
          amount: Number(payment.amount_total) || 0,
          transactionId: payment.external_transaction_id || "N/A",
          isAesthetic: payment.appointments?.providers?.service_categories?.slug === "aesthetic",
        }),
      }).then(() => console.log(`✉️ [ADMIN-REFUND] Correo de reembolso enviado a: ${aptPatient?.users?.email || 'N/A'}`))
        .catch((err: any) => console.error("❌ [ADMIN-REFUND] Error enviando email de reembolso:", err.message));
    }

    return successResponse({
      message: 'Reembolso aprobado y procesado correctamente',
      transactionId: payment.external_transaction_id,
    });
  } catch (error: any) {
    console.error('❌ [ADMIN-REFUND] Error al procesar aprobación de reembolso:', error.message);
    return internalErrorResponse('Failed to approve refund');
  }
}

/**
 * POST /api/admin/payments/refund-requests/:paymentId/reject
 * Rechazar solicitud de reembolso (regresar pago a PAID)
 */
export async function rejectRefund(event: APIGatewayProxyEventV2): Promise<APIGatewayProxyResult> {
  console.log('✅ [ADMIN] POST /api/admin/payments/refund-requests/:paymentId/reject');
  const prisma = getPrismaClient();

  try {
    const pathParts = event.requestContext.http.path.split('/');
    // Formato de ruta esperado: /api/admin/payments/refund-requests/{id}/reject
    const paymentId = pathParts[pathParts.length - 2];

    if (!paymentId) {
      return errorResponse('paymentId es requerido', 400);
    }

    const payment = await prisma.payments.findUnique({
      where: { id: paymentId },
    });

    if (!payment) {
      return errorResponse('Pago no encontrado', 404);
    }

    if (payment.status !== 'REFUND_REQUESTED') {
      return errorResponse('El pago no está en estado de solicitud de reembolso', 400);
    }

    // Regresar el pago a estado PAID
    await prisma.payments.update({
      where: { id: payment.id },
      data: {
        status: 'PAID',
      },
    });

    return successResponse({
      message: 'Solicitud de reembolso rechazada. Los fondos permanecen cobrados.',
    });
  } catch (error: any) {
    console.error('❌ [ADMIN-REFUND] Error al rechazar reembolso:', error.message);
    return internalErrorResponse('Failed to reject refund');
  }
}
