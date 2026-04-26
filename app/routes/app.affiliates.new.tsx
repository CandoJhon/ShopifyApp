import type { ActionFunctionArgs, LoaderFunctionArgs } from "react-router";
import { Form, Link, redirect, useActionData, useNavigation } from "react-router";

import { authenticate } from "../shopify.server";
import prisma from "../db.server";
import { parsePercentageToBasisPoints } from "../lib/money";

/**
 * Formulario para crear un nuevo afiliado.
 *
 * Validaciones:
 * - code: requerido, único por shop, alphanumeric uppercase, 3-32 chars
 * - name: requerido, 2-100 chars
 * - email: opcional, formato email válido
 * - commissionPercentage: requerido, 0-100, hasta 2 decimales (se convierte a basis points)
 *
 * El uniqueness del code se delega a la BD (UNIQUE constraint shop+code).
 * Capturamos el error P2002 de Prisma para mostrar mensaje amigable al usuario.
 */

type ActionData = {
  errors?: {
    code?: string;
    name?: string;
    email?: string;
    commissionPercentage?: string;
    form?: string;
  };
};

export const loader = async ({ request }: LoaderFunctionArgs) => {
  await authenticate.admin(request);
  return null;
};

export const action = async ({ request }: ActionFunctionArgs) => {
  const { session } = await authenticate.admin(request);
  const formData = await request.formData();

  const code = String(formData.get("code") ?? "").trim().toUpperCase();
  const name = String(formData.get("name") ?? "").trim();
  const emailRaw = String(formData.get("email") ?? "").trim();
  const email = emailRaw === "" ? null : emailRaw;
  const commissionPercentageRaw = String(
    formData.get("commissionPercentage") ?? "",
  ).trim();

  const errors: ActionData["errors"] = {};

  if (!code) {
    errors.code = "El código es obligatorio";
  } else if (!/^[A-Z0-9]{3,32}$/.test(code)) {
    errors.code = "El código debe tener 3-32 caracteres alfanuméricos en mayúsculas";
  }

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
    await prisma.affiliate.create({
      data: {
        shop: session.shop,
        code,
        name,
        email,
        commissionBasisPoints,
        active: true,
      },
    });
  } catch (err) {
    if (
      err &&
      typeof err === "object" &&
      "code" in err &&
      err.code === "P2002"
    ) {
      return {
        errors: { code: `Ya existe un afiliado con el código "${code}"` },
      };
    }
    return {
      errors: { form: "Error al crear el afiliado. Inténtalo de nuevo." },
    };
  }

  return redirect("/app/affiliates");
};

export default function NewAffiliate() {
  const actionData = useActionData<typeof action>();
  const navigation = useNavigation();
  const isSubmitting = navigation.state === "submitting";
  const errors = actionData?.errors ?? {};

  return (
    <s-page heading="Crear afiliado">
      <s-link slot="breadcrumb-actions" href="/app/affiliates">
        Afiliados
      </s-link>

      <s-section>
        <Form method="post">
          <s-stack direction="block" gap="base">
            <s-text-field
              label="Código"
              name="code"
              placeholder="TIENDASMART"
              required
              error={errors.code}
              details="Identificador único. Solo mayúsculas, números, 3-32 caracteres."
            />

            <s-text-field
              label="Nombre"
              name="name"
              placeholder="Tienda Smart"
              required
              error={errors.name}
            />

            <s-text-field
              label="Email"
              name="email"
              placeholder="afiliado@ejemplo.com"
              error={errors.email}
              details="Opcional. Para enviar notificaciones."
            />

            <s-text-field
              label="Comisión (%)"
              name="commissionPercentage"
              placeholder="5"
              required
              error={errors.commissionPercentage}
              suffix="%"
              details="Porcentaje de cada venta que se le pagará al afiliado. Ej: 5 = 5%"
            />

            {errors.form && (
              <s-banner tone="critical" heading="Error">
                {errors.form}
              </s-banner>
            )}

            <s-stack direction="inline" gap="base">
              <s-button type="submit" variant="primary">
                {isSubmitting ? "Guardando..." : "Guardar afiliado"}
              </s-button>
              <Link to="/app/affiliates">
                <s-button variant="tertiary">Cancelar</s-button>
              </Link>
            </s-stack>
          </s-stack>
        </Form>
      </s-section>
    </s-page>
  );
}