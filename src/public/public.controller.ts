import { APIGatewayProxyEventV2, APIGatewayProxyResult } from 'aws-lambda';
import { logger } from '../shared/logger';
import { getPrismaClient } from '../shared/prisma';
import { errorResponse, internalErrorResponse, paginatedResponse, successResponse } from '../shared/response';
import { TYPE_TO_SLUG } from '../shared/constants';
import { z } from 'zod';

const providerContactSchema = z.object({
  channel: z.enum(['call', 'whatsapp', 'maps']),
});

export async function registerProviderContact(event: APIGatewayProxyEventV2): Promise<APIGatewayProxyResult> {
  try {
    const parts = event.requestContext.http.path.split('/').filter(Boolean);
    const providerId = parts[parts.length - 2];
    if (!z.string().uuid().safeParse(providerId).success) {
      return errorResponse('Proveedor no encontrado', 404, undefined, event);
    }

    let raw: unknown = {};
    try {
      raw = event.body ? JSON.parse(event.isBase64Encoded ? Buffer.from(event.body, 'base64').toString('utf-8') : event.body) : {};
    } catch {
      return errorResponse('Cuerpo invalido', 400, undefined, event);
    }
    const parsed = providerContactSchema.safeParse(raw);
    if (!parsed.success) {
      return errorResponse('channel invalido', 400, undefined, event);
    }

    const prisma = getPrismaClient();
    const result = await prisma.providers.updateMany({
      where: { id: providerId },
      data: { contact_clicks: { increment: 1 } },
    });
    if (result.count === 0) {
      return errorResponse('Proveedor no encontrado', 404, undefined, event);
    }

    return successResponse({ success: true }, 200, event);
  } catch (error: any) {
    logger.error('Error registering provider contact', error);
    return internalErrorResponse('Failed to register contact', event);
  }
}

export async function getCities(event: APIGatewayProxyEventV2): Promise<APIGatewayProxyResult> {
  try {
    const prisma = getPrismaClient();
    const cities = await prisma.cities.findMany({
      orderBy: { name: 'asc' },
      select: { 
        id: true, 
        name: true, 
        state: true 
      }
    });
    
    return successResponse(cities);
  } catch (error: any) {
    logger.error('Error fetching cities', error);
    return internalErrorResponse('Failed to fetch cities');
  }
}

export async function getPublicSettings(event: APIGatewayProxyEventV2): Promise<APIGatewayProxyResult> {
  try {
    const prisma = getPrismaClient();
    const settings = await prisma.admin_settings.findUnique({
      where: { id: 1 },
      select: {
        require_backup_documents: true
      }
    });
    
    return successResponse({
      requireBackupDocuments: settings ? settings.require_backup_documents : true
    });
  } catch (error: any) {
    logger.error('Error fetching public settings', error);
    return internalErrorResponse('Failed to fetch settings');
  }
}

export async function getPublicProviders(event: APIGatewayProxyEventV2): Promise<APIGatewayProxyResult> {
  const queryParams = event.queryStringParameters || {};
  const rawType = (queryParams.type || queryParams.providerType || "").toLowerCase();
  const targetSlug = TYPE_TO_SLUG[rawType] || rawType;
  const search = queryParams.q || queryParams.search || "";
  const page = parseInt(queryParams.page || "1", 10);
  const limit = parseInt(queryParams.limit || "20", 10);
  const offset = (page - 1) * limit;
  const prisma = getPrismaClient();

  try {
    const where: any = {
      users: { is_active: true },
      provider_branches: { some: { is_active: true } },
    };

    if (targetSlug) {
      where.OR = [
        { service_categories: { slug: targetSlug } },
        { service_categories: { name: { contains: rawType, mode: "insensitive" } } },
      ];
    }

    if (search.trim()) {
      const s = search.trim();
      where.AND = [
        {
          OR: [
            { commercial_name: { contains: s, mode: "insensitive" } },
            { description: { contains: s, mode: "insensitive" } },
          ],
        },
      ];
    }

    const findArgs = {
      where,
      include: {
        users: { select: { email: true, profile_picture_url: true } },
        provider_branches: {
          where: { is_active: true },
          include: { cities: true },
        },
        service_categories: true,
        provider_catalog: {
          where: { is_available: true },
          // Orden estable: la app toma "el primero de la lista" como servicio
          // por defecto, asi que no puede cambiar entre cargas.
          orderBy: { created_at: "asc" },
        },
      },
      skip: offset,
      take: limit,
    };

    let [providersRaw, total]: [any[], number] = await Promise.all([
      (prisma.providers as any).findMany(findArgs),
      (prisma.providers as any).count({ where }),
    ]);

    // Fallback: Si no hay proveedores estrictos con el slug "aesthetic", retornar proveedores activos
    if (providersRaw.length === 0 && page === 1 && (targetSlug === "aesthetic" || targetSlug === "estetica")) {
      const fallbackWhere = {
        users: { is_active: true },
        provider_branches: { some: { is_active: true } },
      };
      [providersRaw, total] = await Promise.all([
        (prisma.providers as any).findMany({
          where: fallbackWhere,
          include: findArgs.include,
          skip: offset,
          take: limit,
        }),
        (prisma.providers as any).count({ where: fallbackWhere }),
      ]);
    }

    const formatted = await Promise.all(providersRaw.map(async (p: any) => {
      const mainBranch = p.provider_branches?.find((b: any) => b.is_main) || p.provider_branches?.[0];
      const branchId = mainBranch?.id;
      let rating = 0;
      let totalReviews = 0;

      if (branchId) {
        const [agg, count] = await Promise.all([
          prisma.reviews.aggregate({
            where: { branch_id: branchId },
            _avg: { rating: true },
          }),
          prisma.reviews.count({
            where: { branch_id: branchId },
          }),
        ]);
        if (agg._avg.rating != null) {
          rating = Number(agg._avg.rating);
        } else if (mainBranch?.rating_cache != null) {
          rating = Number(mainBranch.rating_cache);
        }
        totalReviews = count;
      }

      return {
        id: p.id,
        commercial_name: p.commercial_name || "Centro Estético",
        name: p.commercial_name || "Centro Estético",
        description: p.description || "",
        logo_url: p.logo_url || p.users?.profile_picture_url || "",
        profile_picture_url: p.logo_url || p.users?.profile_picture_url || "",
        address: mainBranch?.address_text || "",
        city: mainBranch?.cities?.name || "",
        phone: mainBranch?.phone || mainBranch?.phone_contact || "",
        rating: Number(rating.toFixed(1)),
        total_reviews: totalReviews,
        services: p.provider_catalog || [],
      };
    }));

    return paginatedResponse(formatted, total, page, limit, 200, event);
  } catch (error: any) {
    logger.error("Error fetching public providers", error);
    return internalErrorResponse("Failed to fetch public providers");
  }
}

export async function getPublicProviderById(event: APIGatewayProxyEventV2): Promise<APIGatewayProxyResult> {
  const path = event.requestContext.http.path;
  const pathParts = path.split("/");
  const providerId = pathParts[pathParts.length - 1];
  const prisma = getPrismaClient();

  try {
    const provider: any = await (prisma.providers as any).findUnique({
      where: { id: providerId },
      include: {
        users: { select: { email: true, profile_picture_url: true } },
        provider_branches: {
          where: { is_active: true },
          include: {
            cities: true,
            provider_schedules: {
              where: { is_active: true },
              orderBy: { day_of_week: "asc" },
            },
          },
        },
        service_categories: true,
        provider_catalog: {
          where: { is_available: true },
          // Orden estable: la app toma "el primero de la lista" como servicio
          // por defecto, asi que no puede cambiar entre cargas.
          orderBy: { created_at: "asc" },
        },
      },
    });

    if (!provider) {
      return internalErrorResponse("Proveedor no encontrado");
    }

    prisma.providers.update({
      where: { id: provider.id },
      data: { profile_views: { increment: 1 } },
    }).catch((err: any) => console.error("Error incrementing profile_views:", err));

    const mainBranch = provider.provider_branches?.find((b: any) => b.is_main) || provider.provider_branches?.[0];
    let reviewBranchId: string = mainBranch?.id || "";
    if (!reviewBranchId) {
      const anyBranch = await prisma.provider_branches.findFirst({
        where: { provider_id: providerId },
        orderBy: [{ is_active: "desc" }, { is_main: "desc" }],
        select: { id: true },
      });
      reviewBranchId = anyBranch?.id || "";
    }
    let rating = 0;
    let totalReviews = 0;

    if (mainBranch?.id) {
      const [agg, count] = await Promise.all([
        prisma.reviews.aggregate({
          where: { branch_id: mainBranch.id },
          _avg: { rating: true },
        }),
        prisma.reviews.count({
          where: { branch_id: mainBranch.id },
        }),
      ]);
      if (agg._avg.rating != null) {
        rating = Number(agg._avg.rating);
      } else if (mainBranch?.rating_cache != null) {
        rating = Number(mainBranch.rating_cache);
      }
      totalReviews = count;
    }

    let images: string[] = [];
    if (Array.isArray(mainBranch?.preview_images) && mainBranch.preview_images.length > 0) {
      images = mainBranch.preview_images;
    } else if (provider.logo_url) {
      images = [provider.logo_url];
    } else if (provider.users?.profile_picture_url) {
      images = [provider.users.profile_picture_url];
    } else {
      images = ["https://images.unsplash.com/photo-1560750588-73207b1ef5b8?w=800"];
    }

    const services = provider.provider_catalog || [];

    const specPriceRecord = await prisma.provider_specialties.findFirst({
      where: { provider_id: providerId },
    });
    // Mismo criterio y mismo orden que usa appointments.controller al cobrar una
    // cita sin servicio elegido: lo que se muestra aqui tiene que ser lo que se
    // cobra. Si el proveedor no configuro tarifa se devuelve 0 (antes se
    // mostraba un 55 inventado que nadie iba a cobrar).
    const priceRecord = await prisma.consultation_prices.findFirst({
      where: { provider_id: providerId, is_active: true },
      orderBy: { created_at: "asc" },
    });
    const consultationPrice = specPriceRecord?.fee != null && Number(specPriceRecord.fee) > 0
      ? Number(specPriceRecord.fee)
      : (priceRecord?.price ? Number(priceRecord.price) : 0);

    const formatted = {
      id: provider.id,
      branchId: reviewBranchId,
      mainBranchId: reviewBranchId,
      commercial_name: provider.commercial_name || "Centro Estético",
      name: provider.commercial_name || "Centro Estético",
      description: provider.description || "",
      logo_url: provider.logo_url || provider.users?.profile_picture_url || "",
      profile_picture_url: provider.logo_url || provider.users?.profile_picture_url || "",
      images: images.length > 0 ? images : [provider.logo_url || "https://images.unsplash.com/photo-1560750588-73207b1ef5b8?w=800"],
      address: mainBranch?.address_text || "",
      city: mainBranch?.cities?.name || "",
      phone: mainBranch?.phone || mainBranch?.phone_contact || "",
      price: consultationPrice,
      consultation_price: consultationPrice,
      tarifas: { consulta: consultationPrice },
      rating: Number(rating.toFixed(1)),
      total_reviews: totalReviews,
      services: services,
      schedules: mainBranch?.provider_schedules || [],
      reviews: []
    };

    return successResponse(formatted);
  } catch (error: any) {
    logger.error("Error fetching provider by id", error);
    return internalErrorResponse("Error al obtener detalle del centro");
  }
}