import type { LoaderFunctionArgs } from "react-router";
import { Link, useLoaderData, useSearchParams } from "react-router";

import { authenticate } from "../shopify.server";
import prisma from "../db.server";
import { formatCents } from "../lib/money";

/**
 * Página de Ventas Referidas — lista global de todas las conversions.
 *
 * Funcionalidades:
 * - Filtro por estado (todos, pending, charged, failed) via query param
 * - Filtro por afiliado via query param
 * - Tabla con paginación simple (últimas 100 conversions por defecto)
 * - Resumen de totales en la parte superior
 *
 * Notas de diseño:
 * - Los filtros usan query string en lugar de POST/state, lo que permite
 *   compartir URLs filtradas y respeta el modelo de URL-as-state de React Router
 * - El límite de 100 evita problemas de performance en escala (puede agregarse
 *   paginación cursor-based en el futuro si es necesario)
 */

type ConversionStatus = "PENDING" | "CHARGED" | "FAILED";
type BadgeTone = "info" | "success" | "critical" | "auto" | "neutral" | "caution" | "warning";

const STATUS_LABELS: Record<ConversionStatus, string> = {
  PENDING: "Pendiente",
  CHARGED: "Cobrado",
  FAILED: "Fallido",
};

const STATUS_TONES: Record<ConversionStatus, BadgeTone> = {
  PENDING: "info",
  CHARGED: "success",
  FAILED: "critical",
};

export const loader = async ({ request }: LoaderFunctionArgs) => {
  const { session } = await authenticate.admin(request);
  const url = new URL(request.url);

  // Parse filtros desde query string
  const statusFilter = url.searchParams.get("status");
  const affiliateFilter = url.searchParams.get("affiliate");

  // Construir el where clause dinámicamente
  const where: {
    shop: string;
    status?: "PENDING" | "CHARGED" | "FAILED";
    affiliateId?: string;
  } = { shop: session.shop };

  if (statusFilter && ["PENDING", "CHARGED", "FAILED"].includes(statusFilter)) {
    where.status = statusFilter as "PENDING" | "CHARGED" | "FAILED";
  }

  if (affiliateFilter) {
    where.affiliateId = affiliateFilter;
  }

  // Cargar conversions filtradas
  const conversions = await prisma.conversion.findMany({
    where,
    include: {
      affiliate: {
        select: { id: true, code: true, name: true },
      },
    },
    orderBy: { createdAt: "desc" },
    take: 100,
  });

  // Cargar afiliados activos para el filtro
  const affiliates = await prisma.affiliate.findMany({
    where: { shop: session.shop },
    select: { id: true, code: true, name: true },
    orderBy: { code: "asc" },
  });

  // Calcular totales del filtro actual
  const totals = conversions.reduce(
    (acc, c) => ({
      sales: acc.sales + c.orderTotalCents,
      commission: acc.commission + c.commissionCents,
      count: acc.count + 1,
    }),
    { sales: 0, commission: 0, count: 0 },
  );

  return {
    conversions,
    affiliates,
    totals,
    filters: { status: statusFilter, affiliate: affiliateFilter },
  };
};

export default function ConversionsIndex() {
  const { conversions, affiliates, totals, filters } =
    useLoaderData<typeof loader>();
  const [searchParams, setSearchParams] = useSearchParams();

  // Helper para actualizar un filtro sin tocar los demás
  const updateFilter = (key: string, value: string | null) => {
    const newParams = new URLSearchParams(searchParams);
    if (value && value !== "all") {
      newParams.set(key, value);
    } else {
      newParams.delete(key);
    }
    setSearchParams(newParams, { replace: true });
  };

  return (
    <s-page heading="Ventas referidas">
      {/* ============================================================ */}
      {/* Resumen del filtro actual */}
      {/* ============================================================ */}
      <s-section heading="Resumen">
        <s-stack direction="inline" gap="base">
          <s-box
            padding="base"
            borderWidth="base"
            borderRadius="base"
            background="subdued"
            inlineSize="33%"
          >
            <s-stack direction="block" gap="small-200">
              <s-text type="strong">Resultados</s-text>
              <s-heading>{totals.count}</s-heading>
              <s-paragraph>
                {totals.count === 1 ? "venta encontrada" : "ventas encontradas"}
              </s-paragraph>
            </s-stack>
          </s-box>

          <s-box
            padding="base"
            borderWidth="base"
            borderRadius="base"
            background="subdued"
            inlineSize="33%"
          >
            <s-stack direction="block" gap="small-200">
              <s-text type="strong">Total ventas</s-text>
              <s-heading>{formatCents(totals.sales)}</s-heading>
              <s-paragraph>Suma del valor de las órdenes</s-paragraph>
            </s-stack>
          </s-box>

          <s-box
            padding="base"
            borderWidth="base"
            borderRadius="base"
            background="subdued"
            inlineSize="33%"
          >
            <s-stack direction="block" gap="small-200">
              <s-text type="strong">Total comisiones</s-text>
              <s-heading>{formatCents(totals.commission)}</s-heading>
              <s-paragraph>Comisión de la app (5%)</s-paragraph>
            </s-stack>
          </s-box>
        </s-stack>
      </s-section>

      {/* ============================================================ */}
      {/* Filtros */}
      {/* ============================================================ */}
      <s-section heading="Filtros">
        <s-stack direction="inline" gap="base">
          <s-select
            label="Estado"
            value={filters.status ?? "all"}
            onChange={(e: { currentTarget: { value: string } }) =>
              updateFilter("status", e.currentTarget.value)
            }
          >
            <s-option value="all">Todos</s-option>
            <s-option value="PENDING">Pendiente</s-option>
            <s-option value="CHARGED">Cobrado</s-option>
            <s-option value="FAILED">Fallido</s-option>
          </s-select>

          <s-select
            label="Afiliado"
            value={filters.affiliate ?? "all"}
            onChange={(e: { currentTarget: { value: string } }) =>
              updateFilter("affiliate", e.currentTarget.value)
            }
          >
            <s-option value="all">Todos</s-option>
            {affiliates.map((aff) => (
              <s-option key={aff.id} value={aff.id}>
                {aff.code} — {aff.name}
              </s-option>
            ))}
          </s-select>
        </s-stack>
      </s-section>

      {/* ============================================================ */}
      {/* Tabla de conversions */}
      {/* ============================================================ */}
      <s-section heading="Listado">
        {conversions.length === 0 ? (
          <s-paragraph>
            No hay ventas referidas que coincidan con los filtros aplicados.
          </s-paragraph>
        ) : (
          <s-table>
            <s-table-header-row>
              <s-table-header>Order ID</s-table-header>
              <s-table-header>Afiliado</s-table-header>
              <s-table-header>Total venta</s-table-header>
              <s-table-header>Comisión</s-table-header>
              <s-table-header>Estado</s-table-header>
              <s-table-header>Fecha</s-table-header>
            </s-table-header-row>
            <s-table-body>
              {conversions.map((conv) => (
                <s-table-row key={conv.id}>
                  <s-table-cell>
                    <s-text type="strong">{conv.orderId}</s-text>
                  </s-table-cell>
                  <s-table-cell>
                    <Link to={`/app/affiliates/${conv.affiliate.id}`}>
                      {conv.affiliate.code}
                    </Link>
                  </s-table-cell>
                  <s-table-cell>
                    {formatCents(conv.orderTotalCents)}
                  </s-table-cell>
                  <s-table-cell>
                    {formatCents(conv.commissionCents)}
                  </s-table-cell>
                  <s-table-cell>
                    <s-badge tone={STATUS_TONES[conv.status as ConversionStatus]}>
                      {STATUS_LABELS[conv.status as ConversionStatus]}
                    </s-badge>
                  </s-table-cell>
                  <s-table-cell>
                    {new Date(conv.createdAt).toLocaleString("es-EC", {
                      dateStyle: "short",
                      timeStyle: "short",
                    })}
                  </s-table-cell>
                </s-table-row>
              ))}
            </s-table-body>
          </s-table>
        )}
      </s-section>
    </s-page>
  );
}