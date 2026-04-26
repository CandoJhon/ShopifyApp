import type { LoaderFunctionArgs } from "react-router";
import { Link, useLoaderData } from "react-router";

import { authenticate } from "../shopify.server";
import prisma from "../db.server";
import { formatBasisPoints } from "../lib/money";

/**
 * Lista de afiliados del merchant.
 *
 * Carga todos los afiliados (activos e inactivos) del shop actual.
 * Los inactivos aparecen con badge gris para que el merchant sepa que
 * existen pero ya no aceptan nuevas conversiones.
 */
export const loader = async ({ request }: LoaderFunctionArgs) => {
  const { session } = await authenticate.admin(request);


  const affiliates = await prisma.affiliate.findMany({
    where: { shop: session.shop },
    orderBy: [{ active: "desc" }, { createdAt: "desc" }],
    include: {
      _count: {
        select: { conversions: true },
      },
    },
  });

  return { affiliates };
};

export default function AffiliatesIndex() {
  const { affiliates } = useLoaderData<typeof loader>();

  return (
    <s-page heading="Afiliados">
      <s-button slot="primary-action" href="/app/affiliates/new">
        Crear afiliado
      </s-button>

      <s-section>
        {affiliates.length === 0 ? (
          <s-stack direction="block" gap="base">
            <s-heading>Aún no hay afiliados</s-heading>
            <s-paragraph>
              Crea tu primer afiliado para empezar a rastrear ventas referidas.
            </s-paragraph>
            <s-button href="/app/affiliates/new" variant="primary">
              Crear el primer afiliado
            </s-button>
          </s-stack>
        ) : (
          <s-table>
            <s-table-header-row>
              <s-table-header>Código</s-table-header>
              <s-table-header>Nombre</s-table-header>
              <s-table-header>Email</s-table-header>
              <s-table-header>Comisión</s-table-header>
              <s-table-header>Ventas</s-table-header>
              <s-table-header>Estado</s-table-header>
              <s-table-header>Acciones</s-table-header>
            </s-table-header-row>
            <s-table-body>
                {affiliates.map((aff) => (
                <s-table-row key={aff.id}>
                    <s-table-cell>
                    <s-text type="strong">{aff.code}</s-text>
                    </s-table-cell>
                    <s-table-cell>{aff.name}</s-table-cell>
                    <s-table-cell>{aff.email ?? "—"}</s-table-cell>
                    <s-table-cell>
                    {formatBasisPoints(aff.commissionBasisPoints)}
                    </s-table-cell>
                    <s-table-cell>{aff._count.conversions}</s-table-cell>
                    <s-table-cell>
                    {aff.active ? (
                        <s-badge tone="success">Activo</s-badge>
                    ) : (
                        <s-badge>Inactivo</s-badge>
                    )}
                    </s-table-cell>
                    <s-table-cell>
                    <Link to={`/app/affiliates/${aff.id}`}>Editar</Link>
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