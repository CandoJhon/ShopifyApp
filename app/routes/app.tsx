import type { HeadersFunction, LoaderFunctionArgs } from "react-router";
import { Outlet, useLoaderData, useRouteError } from "react-router";
import { boundary } from "@shopify/shopify-app-react-router/server";
import { AppProvider } from "@shopify/shopify-app-react-router/react";

import { authenticate, USAGE_PLAN } from "../shopify.server";
import { syncSubscriptionState } from "../lib/subscription.server";

export const loader = async ({ request }: LoaderFunctionArgs) => {
  const { billing, session } = await authenticate.admin(request);

  // Determine if this is a test charge. Dev stores require test=true otherwise
  // Shopify rejects the subscription. We use NODE_ENV as the discriminator.
  const isTest = process.env.NODE_ENV !== "production";

  // billing.require enforces that an active subscription exists before allowing
  // access to the app. If none exists, onFailure runs which redirects the
  // merchant to Shopify's approval page via billing.request.
  //
  // Type assertions ('as any') are needed here because the SDK's billing types
  // use conditional generics that fail to infer plan names correctly.
  // The runtime behavior is correct; this is purely a TypeScript inference issue
  // with @shopify/shopify-app-react-router@1.2.0.
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  await billing.require({
    plans: [USAGE_PLAN],
    isTest,
    onFailure: async () =>
      billing.request({
        plan: USAGE_PLAN,
        isTest,
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      } as any),
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  } as any);

  // Sync the active subscription state to our local DB.
  // Non-blocking: if Shopify is rate-limited, the merchant can still browse the app.
  try {
    await syncSubscriptionState(billing, session.shop, USAGE_PLAN, isTest);
  } catch (err) {
    console.error(
      `[app loader] Failed to sync subscription for ${session.shop}:`,
      err,
    );
  }

  return {
    apiKey: process.env.SHOPIFY_API_KEY ?? "",
  };
};

export default function App() {
  const { apiKey } = useLoaderData<typeof loader>();
  return (
    <AppProvider embedded apiKey={apiKey}>
      <s-app-nav>
        <s-link href="/app">Home</s-link>
        <s-link href="/app/affiliates">Afiliados</s-link>
        <s-link href="/app/conversions">Ventas referidas</s-link>
      </s-app-nav>
      <Outlet />
    </AppProvider>
  );
}

// Shopify needs React Router to catch some thrown responses,
// so that their headers are included in the response.
export function ErrorBoundary() {
  return boundary.error(useRouteError());
}

export const headers: HeadersFunction = (headersArgs) => {
  return boundary.headers(headersArgs);
};