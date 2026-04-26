import type { ActionFunctionArgs, LoaderFunctionArgs } from "react-router";
import {
  Form,
  Link,
  redirect,
  useActionData,
  useLoaderData,
  useNavigation,
} from "react-router";

import { authenticate } from "../shopify.server";
import prisma from "../db.server";
import {
  formatCents,
  parsePercentageToBasisPoints,
} from "../lib/money";

/**
 * Página de detalle/edición de un afiliado.
 *
 * Permite:
 * - Ver datos del afiliado
 * - Editar nombre, email, comisión, estado activo
 * - El código (`code`) NO se puede editar — es el identificador estable
 *   usado en las URLs de tracking. Cambiarlo rompería los enlaces existentes.
 * - Ver historial de conversiones del afiliado (últimas 20)
 */

type ActionData = {
  errors?: {
    name?: string;
    email?: string;
    commissionPercentage?: string;
    form?: string;
  };
  success?: boolean;
};

export const loader = async ({ params, request }: LoaderFunctionArgs) => {
  const { session } = await authenticate.admin(request);
  const id = params.id;

  if (!id) {
    throw new Response("Not Found", { status: 404 });
  }

  const affiliate = await prisma.affiliate.findFirst({
    where: { id, shop: session.shop },
    include: {
      conversions: {
        orderBy: { createdAt: "desc" },
        take: 20,
      },
    },
  });

  if (!affiliate) {
    throw new Response("Affiliate not found", { status: 404 });
  }

  return { affiliate };
};

export const action = async ({ params, request }: ActionFunctionArgs) => {
  const { session } = await authenticate.admin(request);
  const id = params.id;

  if (!id) {
    throw new Response("Not Found", { status: 404 });
  }

  // Verificar que el afiliado pertenece a este shop antes de modificar
  const existing = await prisma.affiliate.findFirst({
    where: { id, shop: session.shop },
  });

  if (!existing) {
    throw new Response("Affiliate not found", { status: 404 });
  }

  const formData = await request.formData();
  const intent = String(formData.get("intent") ?? "");

  // ===========================================================================
  // Action: Toggle active state (soft delete)
  // ===========================================================================
  if (intent === "toggle-active") {
    await prisma.affiliate.update({
      where: { id },
      data: { active: !existing.active },
    });
    return { success: true };
  }

  // ===========================================================================
  // Action: Update affiliate data
  // ===========================================================================
  const name = String(formData.get("name") ?? "").trim();
  const emailRaw = String(formData.get("email") ?? "").trim();
  const email = emailRaw === "" ? null : emailRaw;
  const commissionPercentageRaw = String(
    formData.get("commissionPercentage") ?? "",
  ).trim();

  const errors: ActionData["errors"] = {};

  if (!name) {
    errors.name = "El nombre es obligatorio";
  } else if (name.length < 2 || name.length > 100) {
    errors.name = "El nombre debe tener entre 2 y 100 caracteres";
  }

  if (email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
    errors.email = "El email no tiene un formato válido";
  }

  let commissionBasisPoints = 0;
  if (!commissionPercentageRaw) {
    errors.commissionPercentage = "La comisión es obligatoria";
  } else {
    try {
      commissionBasisPoints = parsePercentageToBasisPoints(
        commissionPercentageRaw,
      );
      if (commissionBasisPoints < 0 || commissionBasisPoints > 10000) {
        errors.commissionPercentage = "La comisión debe estar entre 0% y 100%";
      }
    } catch {
      errors.commissionPercentage = "Formato inválido (usa números, ej: 5 o 5.5)";
    }
  }

  if (Object.keys(errors).length > 0) {
    return { errors };
  }

  try {
    await prisma.affiliate.update({
      where: { id },
      data: { name, email, commissionBasisPoints },
    });
  } catch {
    return {
      errors: { form: "Error al actualizar el afiliado. Inténtalo de nuevo." },
    };
  }

  return redirect("/app/affiliates");
};

export default function EditAffiliate() {
  const { affiliate } = useLoaderData<typeof loader>();
  const actionData = useActionData<typeof action>();
  const navigation = useNavigation();
  const isSubmitting = navigation.state === "submitting";
  const errors = actionData?.errors ?? {};

  // Convertir basis points a porcentaje string para el input
  const commissionPercentage = (affiliate.commissionBasisPoints / 100).toString();

  return (
    <s-page heading={affiliate.name}>
      <s-link slot="breadcrumb-actions" href="/app/affiliates">
        Afiliados
      </s-link>

      {/* ============================================================ */}
      {/* Datos del afiliado */}
      {/* ============================================================ */}
      <s-section heading="Datos del afiliado">
        <Form method="post">
          <s-stack direction="block" gap="base">
            <s-text-field
              label="Código"
              value={affiliate.code}
              disabled
              details="El código no se puede modificar para mantener la integridad de los enlaces de tracking."
            />

            <s-text-field
              label="Nombre"
              name="name"
              defaultValue={affiliate.name}
              required
              error={errors.name}
            />

            <s-text-field
              label="Email"
              name="email"
              defaultValue={affiliate.email ?? ""}
              error={errors.email}
            />

            <s-text-field
              label="Comisión (%)"
              name="commissionPercentage"
              defaultValue={commissionPercentage}
              required
              error={errors.commissionPercentage}
              suffix="%"
            />

            {errors.form && (
              <s-banner tone="critical" heading="Error">
                {errors.form}
              </s-banner>
            )}

            <s-stack direction="inline" gap="base">
              <s-button type="submit" variant="primary">
                {isSubmitting ? "Guardando..." : "Guardar cambios"}
              </s-button>
              <Link to="/app/affiliates">
                <s-button variant="tertiary">Cancelar</s-button>
              </Link>
            </s-stack>
          </s-stack>
        </Form>
      </s-section>

      {/* ============================================================ */}
      {/* Estado activo / Soft delete */}
      {/* ============================================================ */}
      <s-section heading="Estado">
        <s-stack direction="block" gap="base">
          <s-paragraph>
            Estado actual:{" "}
            {affiliate.active ? (
              <s-badge tone="success">Activo</s-badge>
            ) : (
              <s-badge>Inactivo</s-badge>
            )}
          </s-paragraph>
          <s-paragraph>
            {affiliate.active
              ? "Los afiliados activos pueden generar nuevas ventas referidas."
              : "Los afiliados inactivos ya no aceptan nuevas conversiones, pero el historial se preserva."}
          </s-paragraph>
          <Form method="post">
            <input type="hidden" name="intent" value="toggle-active" />
            <s-button
              type="submit"
              variant="secondary"
              tone={affiliate.active ? "critical" : "auto"}
            >
              {affiliate.active ? "Desactivar afiliado" : "Reactivar afiliado"}
            </s-button>
          </Form>
        </s-stack>
      </s-section>

      {/* ============================================================ */}
      {/* Historial de conversiones */}
      {/* ============================================================ */}
      <s-section heading="Historial de ventas referidas">
        {affiliate.conversions.length === 0 ? (
          <s-paragraph>
            Este afiliado aún no ha generado ventas referidas.
          </s-paragraph>
        ) : (
          <s-table>
            <s-table-header-row>
              <s-table-header>Order ID</s-table-header>
              <s-table-header>Total venta</s-table-header>
              <s-table-header>Comisión</s-table-header>
              <s-table-header>Estado</s-table-header>
              <s-table-header>Fecha</s-table-header>
            </s-table-header-row>
            <s-table-body>
              {affiliate.conversions.map((conv) => (
                <s-table-row key={conv.id}>
                  <s-table-cell>
                    <s-text type="strong">{conv.orderId}</s-text>
                  </s-table-cell>
                  <s-table-cell>{formatCents(conv.orderTotalCents)}</s-table-cell>
                  <s-table-cell>{formatCents(conv.commissionCents)}</s-table-cell>
                  <s-table-cell>
                    {conv.status === "CHARGED" && (
                      <s-badge tone="success">Cobrado</s-badge>
                    )}
                    {conv.status === "PENDING" && (
                      <s-badge tone="info">Pendiente</s-badge>
                    )}
                    {conv.status === "FAILED" && (
                      <s-badge tone="critical">Fallido</s-badge>
                    )}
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