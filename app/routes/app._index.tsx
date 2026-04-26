import type {
  HeadersFunction,
  LoaderFunctionArgs,
} from "react-router";
import { Link, useLoaderData } from "react-router";
import { boundary } from "@shopify/shopify-app-react-router/server";

import { authenticate } from "../shopify.server";
import prisma from "../db.server";
import { formatCents } from "../lib/money";

/**
 * Dashboard principal del Affiliate & Commission Engine.
 *
 * Muestra métricas clave del programa de afiliados:
 *
 * 1. Total ventas referidas (suma de orderTotalCents)
 * 2. Comisión generada para la app (5% fija que cobra Converxity)
 * 3. Comisión a pagar a afiliados (variable según commissionBasisPoints
 *    de cada afiliado — calculada en runtime sobre orderTotalCents)
 *
 * Adicionalmente muestra:
 * - Cantidad de afiliados activos
 * - Última actividad (timestamp de la última conversion)
 *
 * Las métricas filtran SOLO conversions con status CHARGED para reflejar
 * el dinero real ya facturado (no incluye PENDING ni FAILED).
 */

export const loader = async ({ request }: LoaderFunctionArgs) => {
  const { session } = await authenticate.admin(request);

  // ===========================================================================
  // Aggregate metrics — solo conversions cobradas (status = CHARGED)
  // ===========================================================================

  // Cargamos las conversions con sus afiliados para calcular la comisión
  // del afiliado en runtime (depende de cada commissionBasisPoints individual).
  const chargedConversions = await prisma.conversion.findMany({
    where: { shop: session.shop, status: "CHARGED" },
    include: {
      affiliate: {
        select: { commissionBasisPoints: true },
      },
    },
  });

  // Total ventas referidas (suma de orderTotalCents)
  const totalSalesCents = chargedConversions.reduce(
    (sum, c) => sum + c.orderTotalCents,
    0,
  );

  // Comisión para la app (5% fijo — viene de commissionCents que ya está calculado)
  const totalAppCommissionCents = chargedConversions.reduce(
    (sum, c) => sum + c.commissionCents,
    0,
  );

  // Comisión para los afiliados (variable por afiliado)
  // Fórmula: orderTotalCents * commissionBasisPoints / 10000
  const totalAffiliateCommissionCents = chargedConversions.reduce((sum, c) => {
    const cents = Math.round(
      (c.orderTotalCents * c.affiliate.commissionBasisPoints) / 10000,
    );
    return sum + cents;
  }, 0);

  // Métricas adicionales
  const activeAffiliatesCount = await prisma.affiliate.count({
    where: { shop: session.shop, active: true },
  });

  const totalConversionsCount = chargedConversions.length;

  // Última actividad (incluye PENDING para mostrar actividad reciente)
  const lastConversion = await prisma.conversion.findFirst({
    where: { shop: session.shop },
    orderBy: { createdAt: "desc" },
    select: { createdAt: true, status: true },
  });

  return {
    totalSalesCents,
    totalAppCommissionCents,
    totalAffiliateCommissionCents,
    activeAffiliatesCount,
    totalConversionsCount,
    lastConversion,
  };
};

export default function DashboardIndex() {
  const data = useLoaderData<typeof loader>();

  const lastActivityText = data.lastConversion
    ? new Date(data.lastConversion.createdAt).toLocaleString("es-EC", {
        dateStyle: "long",
        timeStyle: "short",
      })
    : "Sin actividad aún";

  return (
    <s-page heading="Dashboard">
      <Link to="/app/affiliates" slot="primary-action">
        <s-button variant="primary">Gestionar afiliados</s-button>
      </Link>

      {/* ============================================================ */}
      {/* Métricas principales (3 cards en grid) */}
      {/* ============================================================ */}
      <s-section heading="Métricas del programa">
        <s-stack direction="inline" gap="base">
          {/* Card 1: Total ventas referidas */}
          <s-box
            padding="base"
            borderWidth="base"
            borderRadius="base"
            background="subdued"
            inlineSize="33%"
          >
            <s-stack direction="block" gap="small-200">
              <s-text type="strong">Ventas referidas</s-text>
              <s-heading>{formatCents(data.totalSalesCents)}</s-heading>
              <s-paragraph>
                {data.totalConversionsCount}{" "}
                {data.totalConversionsCount === 1
                  ? "venta cobrada"
                  : "ventas cobradas"}
              </s-paragraph>
            </s-stack>
          </s-box>

          {/* Card 2: Comisión de la app */}
          <s-box
            padding="base"
            borderWidth="base"
            borderRadius="base"
            background="subdued"
            inlineSize="33%"
          >
            <s-stack direction="block" gap="small-200">
              <s-text type="strong">Comisión de la app</s-text>
              <s-heading>
                {formatCents(data.totalAppCommissionCents)}
              </s-heading>
              <s-paragraph>5% fijo sobre cada venta referida</s-paragraph>
            </s-stack>
          </s-box>

          {/* Card 3: Comisión a afiliados */}
          <s-box
            padding="base"
            borderWidth="base"
            borderRadius="base"
            background="subdued"
            inlineSize="33%"
          >
            <s-stack direction="block" gap="small-200">
              <s-text type="strong">Comisión a afiliados</s-text>
              <s-heading>
                {formatCents(data.totalAffiliateCommissionCents)}
              </s-heading>
              <s-paragraph>
                Total a pagar según comisión configurada
              </s-paragraph>
            </s-stack>
          </s-box>
        </s-stack>
      </s-section>

      {/* ============================================================ */}
      {/* Resumen secundario */}
      {/* ============================================================ */}
      <s-section heading="Resumen">
        <s-stack direction="block" gap="base">
          <s-paragraph>
            <s-text type="strong">Afiliados activos:</s-text>{" "}
            {data.activeAffiliatesCount}
          </s-paragraph>
          <s-paragraph>
            <s-text type="strong">Última actividad:</s-text> {lastActivityText}
          </s-paragraph>
        </s-stack>
      </s-section>

      {/* ============================================================ */}
      {/* Información sobre el modelo de monetización */}
      {/* ============================================================ */}
      <s-section slot="aside" heading="Sobre el modelo">
        <s-paragraph>
          Esta app cobra una tarifa de servicio del{" "}
          <s-text type="strong">5% sobre cada venta referida</s-text>, hasta un
          máximo de $100 USD/mes (capped amount).
        </s-paragraph>
        <s-paragraph>
          Cada afiliado tiene su propio porcentaje de comisión, configurable
          desde la página de gestión de afiliados.
        </s-paragraph>
      </s-section>

      <s-section slot="aside" heading="Acciones rápidas">
        <s-stack direction="block" gap="small-200">
          <Link to="/app/affiliates/new">
            <s-button variant="secondary">Crear nuevo afiliado</s-button>
          </Link>
          <Link to="/app/affiliates">
            <s-button variant="tertiary">Ver todos los afiliados</s-button>
          </Link>
        </s-stack>
      </s-section>
    </s-page>
  );
}

export const headers: HeadersFunction = (headersArgs) => {
  return boundary.headers(headersArgs);
};