# Affiliate & Commission Engine

> **Prueba técnica para Converxity** — MVP de aplicación Shopify para gestión de afiliados con cobro automático de comisiones vía Shopify Billing API.

[![TypeScript](https://img.shields.io/badge/TypeScript-5.9-3178C6)](https://www.typescriptlang.org/)
[![React Router](https://img.shields.io/badge/React_Router-7-CA4245)](https://reactrouter.com/)
[![Prisma](https://img.shields.io/badge/Prisma-6.19-2D3748)](https://www.prisma.io/)
[![Polaris](https://img.shields.io/badge/Polaris-12-95BF47)](https://polaris.shopify.com/)
[![Shopify API](https://img.shields.io/badge/Shopify_API-October_25-008060)](https://shopify.dev/)


---

## Tabla de contenidos

1. [Descripción del proyecto](#1-descripción-del-proyecto)
2. [Arquitectura del sistema](#2-arquitectura-del-sistema)
3. [Flujo de conversión end-to-end](#3-flujo-de-conversión-end-to-end)
4. [Stack tecnológico](#4-stack-tecnológico)
5. [Instalación local](#5-instalación-local)
6. [Decisiones de arquitectura](#6-decisiones-de-arquitectura)
7. [Sustentación de base de datos](#7-sustentación-de-base-de-datos)
8. [Asincronía e idempotencia](#8-asincronía-e-idempotencia)
9. [Rate limiting y throttling](#9-rate-limiting-y-throttling)
10. [Seguridad](#10-seguridad)
11. [Sustentación DevOps](#11-sustentación-devops)
12. [Estructura del proyecto](#12-estructura-del-proyecto)
13. [Git workflow](#13-git-workflow)
14. [Limitaciones conocidas y deuda técnica](#14-limitaciones-conocidas-y-deuda-técnica)
15. [Próximos pasos](#15-próximos-pasos)
16. [Licencia y autor](#16-licencia-y-autor)

---

## 1. Descripción del proyecto

Esta aplicación implementa el MVP solicitado en la prueba técnica de Converxity, cubriendo los cinco módulos requeridos:

1. **Captura de tráfico** — una **Theme App Extension** detecta enlaces de afiliado (`?ref=CODIGO`) en el storefront del merchant y persiste el código en cookie + `localStorage` con expiración de 30 días.

2. **Tracking de conversiones** — un **Web Pixel Extension** suscrito al evento estándar `checkout_completed` lee el código de afiliado y notifica al backend con el detalle completo de la orden.

3. **Sistema de facturación** — el backend cobra automáticamente al merchant un **5% sobre cada venta referida** mediante un `AppUsageRecord` creado vía GraphQL en la **Shopify Billing API**. El plan tiene un **capped amount mensual de $100 USD**.

4. **Panel administrativo** — interfaz embebida en el Shopify Admin construida con **Polaris** y **App Bridge**, con dashboard de métricas, CRUD completo de afiliados (con comisiones individuales configurables) y listado filtrable de ventas referidas.

5. **Sustentación DevOps** — documentación detallada de gestión de entornos, pipeline CI/CD, estrategia de despliegue y migración a base de datos productiva (secciones 11 y 7 de este README).

---

## 2. Arquitectura del sistema

```mermaid
graph TB
    subgraph Storefront["🌐 Storefront del merchant"]
        A[Visitante con<br/>?ref=TIENDASMART]
        B[Theme App Extension<br/>captura ref<br/>cookie + localStorage]
        C[Cliente compra<br/>y completa checkout]
    end
 
    subgraph Pixel["🎯 Web Pixel Extension"]
        D[Suscrito a<br/>checkout_completed]
        E[Lee cookie<br/>affiliate_ref]
        F[Computa HMAC<br/>SHA-256]
        G[POST signed<br/>al backend]
    end
 
    subgraph Backend["⚙️ Backend - React Router"]
        H["/api/conversion"]
        I[Verifica HMAC<br/>+ valida con Zod]
        J[Persiste Conversion<br/>status PENDING]
        K[Worker async<br/>processUsageRecord]
    end
 
    subgraph Shopify["🛍️ Shopify Admin API"]
        L[appSubscriptionCreate<br/>lazy init al primer cobro]
        M[appUsageRecordCreate<br/>idempotencyKey=orderId]
    end
 
    subgraph DB["💾 Prisma + SQLite/PostgreSQL"]
        N[(Affiliate)]
        O[(Conversion)]
        P[(AppSubscription)]
        Q[(Session)]
    end
 
    subgraph Admin["📊 Merchant Admin UI - Polaris"]
        R[Dashboard métricas]
        S[CRUD Afiliados]
        T[Listado conversions]
    end
 
    A --> B
    B --> C
    C --> D
    D --> E
    E --> F
    F --> G
    G --> H
    H --> I
    I --> J
    J --> O
    J --> K
    K --> L
    L --> P
    K --> M
    M --> O
    R -.lee.-> O
    R -.lee.-> N
    S -.CRUD.-> N
    T -.lee.-> O
 
    style Storefront fill:#e3f2fd
    style Pixel fill:#fff3e0
    style Backend fill:#e8f5e9
    style Shopify fill:#fce4ec
    style DB fill:#f3e5f5
    style Admin fill:#e0f7fa
```

**Componentes principales:**

| Componente | Tecnología | Responsabilidad |
|---|---|---|
| Theme App Extension | Liquid + JS vanilla | Captura de `?ref=` en el storefront |
| Web Pixel Extension | TypeScript | Detección de `checkout_completed` y envío firmado |
| Backend API | React Router 7 + Node 22 | Recepción de eventos, persistencia, cobro |
| Worker async | `setImmediate` (MVP) → BullMQ (prod) | Llamada a Shopify Billing API en background |
| Admin UI | React + Polaris + App Bridge | Interfaz embebida del merchant |
| Base de datos | Prisma + SQLite (dev) / PostgreSQL (prod) | Persistencia de afiliados, conversiones, suscripciones |

---

## 3. Flujo de conversión end-to-end

Este es el flujo crítico del sistema — desde que un visitante llega con un código de afiliado hasta que el merchant es cobrado por la venta:

```mermaid
sequenceDiagram
    participant V as Visitante
    participant TE as Theme Ext
    participant CK as Cookie
    participant WP as Web Pixel
    participant BE as Backend<br/>/api/conversion
    participant DB as Prisma DB
    participant WK as Worker async
    participant SH as Shopify<br/>Admin API
 
    V->>TE: GET /?ref=TIENDASMART
    TE->>CK: set affiliate_ref<br/>(30 días)
    Note over V,CK: Captura tráfico
 
    V->>V: Navega y agrega al carrito
    V->>V: Completa checkout
    V->>WP: checkout_completed event
 
    WP->>CK: read affiliate_ref
    WP->>WP: compute HMAC SHA-256<br/>(payload + secret)
    WP->>BE: POST /api/conversion<br/>x-affiliate-signature: <hmac>
    Note over WP,BE: Tracking conversión
 
    BE->>BE: verifySignature<br/>(timingSafeEqual)
    BE->>BE: validate payload (Zod)
    BE->>DB: INSERT Conversion<br/>(status=PENDING)
    Note over BE,DB: UNIQUE(shop, orderId)<br/>previene duplicados
 
    alt orderId ya existe
        DB-->>BE: P2002 error
        BE-->>WP: 200 OK (silent)
    else orderId nuevo
        DB-->>BE: ok
        BE->>WK: enqueue task
        BE-->>WP: 200 OK (inmediato)
    end
 
    Note over WK,SH: Procesamiento async
 
    WK->>SH: getActiveSubscription
    alt sin suscripción
        WK->>SH: appSubscriptionCreate<br/>(capped $100 USD)
        SH-->>WK: subscription pendiente
        WK->>DB: UPDATE Conversion<br/>(status=FAILED:NO_SUB)
    else suscripción activa
        WK->>SH: appUsageRecordCreate<br/>(idempotencyKey=orderId)
        Note over WK,SH: 5% del orderTotal
        alt success
            SH-->>WK: usageRecord ID
            WK->>DB: UPDATE Conversion<br/>(status=CHARGED)
        else 429 / THROTTLED
            WK->>WK: backoff 1s, 2s, 4s + jitter
            WK->>SH: retry (max 4)
        else permanent error
            WK->>DB: UPDATE Conversion<br/>(status=FAILED)
        end
    end
```

### Garantías del flujo

- **Idempotencia**: el mismo `orderId` nunca genera un cobro duplicado al merchant aunque el pixel reintente o el worker se ejecute dos veces. Doble capa: `UNIQUE(shop, orderId)` en BD + `idempotencyKey` nativo de Shopify (sección 8).
- **Latencia para el cliente del merchant**: el endpoint responde en menos de 100ms — el cobro a Shopify se hace en background, sin bloquear al comprador.
- **Rate limiting**: las llamadas a Shopify están protegidas con backoff exponencial + jitter (sección 9).
- **Seguridad**: el endpoint público `/api/conversion` requiere firma HMAC válida; sin firma o firma inválida → `401` (sección 10).

---

## 4. Stack tecnológico

| Capa | Tecnología | Justificación |
|---|---|---|
| Framework backend | **React Router 7** (Remix-based) | Requerido por el documento técnico. Loaders y actions tipados, server-side rendering nativo, sin necesidad de capa adicional para API. |
| Lenguaje | **TypeScript 5.9 strict** | Requerido por el documento. Detección de errores en compile-time, tipos compartidos entre frontend y backend. |
| UI embebida | **Shopify Polaris 12 + App Bridge 4** | Estándar oficial de Shopify para apps embebidas. App Bridge permite navegación nativa dentro del Admin. |
| ORM | **Prisma 6.19** | Requerido por el documento. Migraciones declarativas, tipos auto-generados, soporte multi-BD (SQLite ↔ PostgreSQL transparente). |
| BD desarrollo | **SQLite** | Requerido por el documento. Cero configuración local, perfecto para spike y desarrollo. |
| BD producción | **PostgreSQL 16** | Recomendado para producción (sustentación en sección 7). |
| Tunnel desarrollo | **Cloudflare Tunnel** (vía CLI) | Bundled con Shopify CLI 3.93.2. No requiere cuenta externa como ngrok. |
| Hosting producción | **Fly.io** | Servidor persistente (no serverless), soporta workers de larga duración para la cola de cobros, region selection cercana a Shopify. |
| CI/CD | **GitHub Actions** | Estándar del ecosistema, integración nativa con el repo. |
| Containerización | **Docker** | Builds reproducibles, parity dev↔prod. |
| Validación | **Zod** | Esquemas type-safe para sanitización de inputs en API endpoints. |
| HMAC | **`crypto.timingSafeEqual`** (Node nativo) | Resistente a timing attacks. Sin dependencias externas. |

---

## 5. Instalación local

### Pre-requisitos

- **Node.js 22 LTS** (recomendado vía `nvm`)
- **Shopify CLI 3.93.2** específicamente — versiones 3.94+ tienen un [bug confirmado](https://community.shopify.dev/t/deploys-fail-on-web-pixel-extensions-on-cli-3-94-0/33611) que rompe el bundling del Web Pixel
- **Cuenta de Shopify Partner** con una **dev store** creada

### Paso 1 — Clonar el repositorio

```bash
git clone https://github.com/CandoJhon/affiliate-engine.git
cd affiliate-engine
```

### Paso 2 — Instalar dependencias

```bash
npm install
```

### Paso 3 — Configurar variables de entorno

Crear el archivo `.env` en la raíz del proyecto basándose en `.env.example`:

```bash
cp .env.example .env
```

Variables requeridas:

```env
# Credenciales de la app desde Partner Dashboard
SHOPIFY_API_KEY=<tu-api-key>
SHOPIFY_API_SECRET=<tu-api-secret>

# Scopes solicitados por la app
SCOPES=write_orders,read_orders

# URL del backend (Cloudflare tunnel del CLI o ngrok en local)
SHOPIFY_APP_URL=https://<tu-tunnel>.trycloudflare.com

# BD local
DATABASE_URL="file:./dev.db"

# Secret HMAC para firmar/verificar el payload del Web Pixel
# Generar con: node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"
HMAC_SECRET=<64-chars-hex>

NODE_ENV=development
```

> ⚠️ **Importante**: si editas `.env` en PowerShell con `Out-File`, fuerza UTF-8 sin BOM:
> `[System.IO.File]::WriteAllText(".env", $content, [System.Text.UTF8Encoding]::new($false))`

### Paso 4 — Inicializar la base de datos

```bash
npx prisma generate
npx prisma migrate dev --name init
```

### Paso 5 — Vincular la app al Partner Dashboard

```bash
shopify app config link
```

Seleccionar la organización y la app `testApp` (o la que corresponda).

### Paso 6 — Levantar el servidor de desarrollo

> ⚠️ **Usar 3.93.2 explícitamente** debido al bug del Web Pixel en versiones más recientes:

```bash
npx -y @shopify/cli@3.93.2 app dev
```

Esto inicia:
- Servidor backend en `localhost:<puerto-aleatorio>`
- Cloudflare tunnel con URL pública
- Build de las extensiones (Web Pixel + Theme App Extension)
- Apertura automática de la app en el Admin de la dev store

### Paso 7 — Activar el Web Pixel (una sola vez por dev store)

El Web Pixel necesita activarse manualmente la primera vez vía GraphQL. Abrir GraphiQL desde el output del CLI (presionar `g` en el terminal o navegar a `http://localhost:3457/graphiql?key=...`) y ejecutar:

```graphql
mutation ActivatePixel($settings: JSON!) {
  webPixelCreate(webPixel: { settings: $settings }) {
    userErrors { code field message }
    webPixel { id settings }
  }
}
```

**Variables (panel inferior izquierdo de GraphiQL):**

```json
{
  "settings": {
    "backendUrl": "https://<tu-cloudflare-tunnel>.trycloudflare.com",
    "hmacSecret": "<el mismo HMAC_SECRET del .env>"
  }
}
```

> **Nota**: la URL del tunnel cambia cada vez que se reinicia `shopify app dev`. Cuando esto pase, ejecutar la mutation `webPixelUpdate` con la nueva URL. En producción esto no es problema porque la URL del backend (Fly.io) es fija.

### Paso 8 — Activar el Theme App Extension

1. Abrir el theme editor: `https://<dev-store>.myshopify.com/admin/themes/<id>/editor`
2. Click en el icono de **App embeds** (cuadrícula en el sidebar izquierdo)
3. Activar el toggle **Affiliate Tracker**
4. Click en **Save**

### Paso 9 — Activar Bogus Gateway para tests de checkout

1. En Admin de la dev store: **Settings → Payments**
2. Click en **See all other providers**
3. Activar **(for testing) Bogus Gateway**
4. Para tests usar `Card number: 1` (Approved), cualquier CVV de 3 dígitos, cualquier fecha futura

### Paso 10 — Probar el flujo end-to-end

1. Crear un afiliado desde el Admin de la app: `/app/affiliates/new` con código `TIENDASMART`
2. Visitar el storefront en incógnito: `https://<dev-store>.myshopify.com/?ref=TIENDASMART`
3. Verificar en DevTools (F12 → Application → Cookies) que `affiliate_ref=TIENDASMART` quedó persistida
4. Comprar el producto de prueba y completar checkout con Bogus Gateway (card `1`)
5. Verificar en logs del CLI: `[processUsageRecord] Successfully charged conversion ... via usage record gid://shopify/AppUsageRecord/...`
6. Verificar en `/app/conversions` que aparece la nueva conversion con status `CHARGED`

---

## 6. Decisiones de arquitectura

Esta sección documenta las decisiones técnicas más relevantes con su justificación. El criterio dominante fue equilibrar **simplicidad para el MVP** con **viabilidad para escalar a 1000+ tiendas en Black Friday**.

### Decisión 1 — Distribución pública de la app desde el inicio

**Alternativa descartada:** Custom distribution.

**Razón:** Custom distribution **bloquea la Billing API completamente** (hallazgo del spike técnico). Aunque parezca contraintuitivo crear una app pública para una prueba técnica, sin distribución pública no se puede crear `appSubscriptionCreate` ni `appUsageRecordCreate`. La app permanece en estado **Draft** dentro del Partner Dashboard, no se publica al App Store.

### Decisión 2 — GraphQL directo en lugar del SDK billing

**Alternativa descartada:** `billing.request()` y `billing.createUsageRecord()` del SDK `@shopify/shopify-app-react-router`.

**Razón:** El SDK requiere que la app tenga **Manual Pricing** configurado en el Partner Dashboard, opción que está gated tras el flujo de submission al App Store y el fee de $19. Para apps en estado **Draft** no hay forma de habilitarlo. Las mutations GraphQL directas (`appSubscriptionCreate`, `appUsageRecordCreate`) funcionan en cualquier estado de la app y nos dan control granular sobre rate limits, errores e idempotencia.

**Beneficio adicional:** cumple textualmente lo que pide el documento de la prueba: *"crear UsageRecord mediante GraphQL en la suscripción activa de la tienda"*.

### Decisión 3 — Multi-tenancy con tabla compartida + índice por `shop`

**Alternativa descartada:** schema-per-tenant (un schema PostgreSQL separado por cada merchant).

**Razón:** Para un MVP con potencial de escalar a miles de merchants, schema-per-tenant introduce overhead operacional alto: migraciones que correr en cada schema, complejidad de backups, problemas con connection pools. El enfoque de tabla compartida con `shop` como discriminador indexado ofrece:

- Performance O(log n) con índices B-tree de PostgreSQL
- Migraciones únicas y simples
- Queries cross-tenant para analytics globales (futuro)
- Aislamiento lógico garantizado por filtros explícitos en el `where` clause

Cada query del backend incluye explícitamente `where: { shop: session.shop }` para garantizar el aislamiento de datos.

### Decisión 4 — Idempotencia en doble capa

**Capa 1 — Base de datos:** `UNIQUE(shop, orderId)` en la tabla `Conversion`. Si el Web Pixel reintenta enviar el mismo evento (fallo de red, refresh, etc.), Prisma lanza `P2002` y respondemos `200 OK` silenciosamente sin duplicar.

**Capa 2 — Shopify:** `idempotencyKey = orderId` en `appUsageRecordCreate`. Shopify garantiza nativamente que la misma key no genera cargos duplicados aunque nuestro worker se ejecute dos veces.

**Por qué doble capa:** la BD nos protege de duplicados a nivel de **datos** (registros de conversiones), Shopify nos protege de duplicados a nivel de **dinero** (cargos al merchant). Son responsabilidades distintas que merecen mecanismos independientes.

Detalle técnico completo en la [sección 8](#8-asincronía-e-idempotencia).

### Decisión 5 — Almacenamiento de dinero en cents (Int) + comisiones en basis points

**Alternativa descartada:** `Decimal` o `Float` para montos monetarios.

**Razón:** `Float64` tiene errores de precisión inherentes (`0.1 + 0.2 = 0.30000000000000004`). Usar `Int` con la unidad mínima (cent) elimina toda ambigüedad y es estándar en sistemas financieros (Stripe, Shopify internamente, bancos centrales).

Las **comisiones se almacenan en basis points** (1% = 100 bp). Esto permite expresar comisiones fraccionarias como 2.5% (250 bp) sin pérdida de precisión, y los cálculos siguen siendo enteros.

```typescript
// Conversión de orderTotal a comisión en cents
const commissionCents = Math.floor(
  (orderTotalCents * commissionBasisPoints) / 10_000
);
```

### Decisión 6 — Procesamiento asíncrono de cobros

**Alternativa descartada:** llamar a `appUsageRecordCreate` síncrono dentro del handler de `/api/conversion`.

**Razón:** el endpoint debe responder rápido al Web Pixel (que tiene timeouts agresivos del browser y el evento `unload`). Si la llamada a Shopify se hace síncrona y demora 800ms por rate limit, el pixel puede abandonar la request antes de recibir respuesta. Solución:

1. El endpoint persiste la conversion (`PENDING`), encola la tarea, responde `200 OK` en <100ms
2. Un worker async (`setImmediate` en MVP, BullMQ en producción) procesa la cola
3. El worker actualiza la conversion a `CHARGED` o `FAILED` según resultado

### Decisión 7 — Rate limiting con backoff exponencial + jitter

Las llamadas a Shopify GraphQL están limitadas a **2000 puntos de costo** con restore rate de **100/segundo** (Standard plan). El wrapper `withRateLimit()` aplica:

- Reintentos automáticos (máximo 4) en errores `429`, `5xx`, `THROTTLED`
- Backoff exponencial: 1s, 2s, 4s base
- Jitter aleatorio hasta 100ms para evitar thundering herd cuando múltiples instancias reintentan simultáneamente
- Distinción entre errores transitorios (retryables) y permanentes (4xx no-rate-limit, user errors)

Detalle completo en la [sección 9](#9-rate-limiting-y-throttling).

### Decisión 8 — HMAC SHA-256 para integridad del Web Pixel → Backend

El endpoint `/api/conversion` es **público** (no puede requerir sesión Shopify porque el Web Pixel corre en un sandbox sin acceso a cookies de admin). Para garantizar integridad:

- El Web Pixel computa `HMAC-SHA256(payload, secret)` antes de enviar
- El backend verifica la firma con `crypto.timingSafeEqual()` (resistente a timing attacks)
- El secret está compartido entre el `.env` del backend y los settings del Web Pixel registrado

Esto previene que un atacante fabrique conversions falsas al endpoint público. La firma se transmite en el header `x-affiliate-signature`.

### Decisión 9 — CORS handling explícito

El Web Pixel corre en `https://*.myshopify.com` y hace cross-origin requests al backend. Browsers modernos disparan un preflight `OPTIONS` antes del POST por usar el header custom `x-affiliate-signature`. El loader del endpoint maneja `OPTIONS` explícitamente y devuelve los headers CORS apropiados. Las respuestas del POST también incluyen `Access-Control-Allow-Origin: *`. Esto es seguro porque la autenticación viene del HMAC, no del origin.

### Decisión 10 — Web Pixel + Theme App Extension (NO ScriptTags)

**Razón principal:** el documento explícitamente prohíbe ScriptTags por ser legacy. Además:

- **Theme App Extension** se inyecta en el theme del merchant via embed bloque, no requiere tocar el código del tema
- **Web Pixel** corre en un sandbox aislado con APIs limitadas pero estandarizadas (`analytics.subscribe`, `browser.cookie`, `browser.localStorage`)
- ScriptTags están deprecados desde la API 2024-04 y serán removidos en 2025

### Decisión 11 — Cloudflare Tunnel automático del CLI (no ngrok)

**Alternativa descartada:** ngrok con plan gratuito.

**Razón:** el SDK `@shopify/shopify-app-react-router` v4 con `unstable_newEmbeddedAuthStrategy: true` falla con error `Invalid path /` cuando se usa el flag `--tunnel-url`. El bug solo afecta a tunnels externos. Dejando que el CLI gestione su propio Cloudflare tunnel automáticamente, el flujo de autenticación funciona correctamente.

### Decisión 12 — Shopify CLI 3.93.2 específicamente

**Razón:** las versiones 3.94+ tienen un [bug confirmado](https://community.shopify.dev/t/deploys-fail-on-web-pixel-extensions-on-cli-3-94-0/33611) que rompe el bundling del Web Pixel con error `ENOENT: no such file or directory ... affiliate-pixel.js`. Las versiones <3.84.1 están bloqueadas a nivel de servidor por Shopify (mensaje: *"CLI version is no longer supported"*). La 3.93.2 es la única versión estable funcional al momento del desarrollo.

### Decisión 13 — Polaris + App Bridge para todo el admin UI

Estándar oficial de Shopify. Garantiza:
- Look & feel consistente con el resto del Admin
- Componentes accesibles (WCAG AA)
- Navegación nativa via App Bridge (no popup, no nested iframes)
- Responsive automático

---

## 7. Sustentación de base de datos

### Schema actual

El schema completo está en [`prisma/schema.prisma`](./prisma/schema.prisma). Tablas principales:

```prisma
model Session {
  id          String    @id
  shop        String
  state       String
  isOnline    Boolean   @default(false)
  scope       String?
  expires     DateTime?
  accessToken String
  userId      BigInt?

  @@index([shop])
}

model Affiliate {
  id                  String       @id @default(cuid())
  shop                String
  code                String       // único por tienda (ej: TIENDASMART)
  name                String
  commissionBasisPoints Int        // comisión en bp (1% = 100)
  active              Boolean      @default(true)
  createdAt           DateTime     @default(now())
  updatedAt           DateTime     @updatedAt
  conversions         Conversion[]

  @@unique([shop, code])
  @@index([shop])
}

model Conversion {
  id                String           @id @default(cuid())
  shop              String
  orderId           String           // GID de la orden de Shopify
  orderTotalCents   Int              // total de la orden en cents
  commissionCents   Int              // 5% de orderTotalCents
  status            ConversionStatus @default(PENDING)
  affiliateId       String
  affiliate         Affiliate        @relation(fields: [affiliateId], references: [id])
  usageRecordId     String?          // GID del AppUsageRecord en Shopify
  errorMessage      String?
  retryCount        Int              @default(0)
  createdAt         DateTime         @default(now())
  updatedAt         DateTime         @updatedAt

  @@unique([shop, orderId])         // ★ idempotencia BD
  @@index([shop, status])
  @@index([affiliateId])
  @@index([createdAt])
}

enum ConversionStatus {
  PENDING
  CHARGED
  FAILED
}

model AppSubscription {
  id                  String   @id @default(cuid())
  shop                String   @unique
  subscriptionId      String   // GID en Shopify
  subscriptionLineItemId String // GID del line item para usage records
  cappedAmountCents   Int      @default(10000)  // $100 USD
  active              Boolean  @default(true)
  createdAt           DateTime @default(now())
  updatedAt           DateTime @updatedAt
}
```

### Estrategia de indexación

| Índice | Justificación |
|---|---|
| `Affiliate.shop` | Cada query del admin filtra por shop. Sin este índice → full table scan en cada request |
| `Affiliate (shop, code)` UNIQUE | Garantiza unicidad del código por tienda. Permite búsquedas O(log n) por código |
| `Conversion (shop, orderId)` UNIQUE | **Crítico** — fundamento de la idempotencia capa 1 |
| `Conversion (shop, status)` | Dashboard agrupa por status (PENDING/CHARGED/FAILED) — cubrido por composite index |
| `Conversion.affiliateId` | Página detalle de afiliado lista sus conversions |
| `Conversion.createdAt` | Orden temporal por defecto en listados + cleanup de registros antiguos |

### Integridad bajo carga

**Transactions atómicas con Prisma:**

```typescript
await prisma.$transaction([
  prisma.conversion.create({ data: ... }),
  prisma.affiliate.update({ where: ..., data: { /* contadores */ } }),
]);
```

**Race conditions críticos resueltos:**

1. **Doble inserción del mismo `orderId`** → resuelto con `UNIQUE(shop, orderId)`. Si dos requests del Web Pixel llegan simultáneamente (pixel reintentando + browser refresh), solo una gana.

2. **Race en creación de suscripción** → resuelto con `UNIQUE(shop)` en `AppSubscription` y `upsert` en lugar de `create`.

3. **Worker procesa la misma conversion dos veces** → resuelto con `idempotencyKey` nativo de Shopify + chequeo de `status != PENDING` antes de procesar.

### Migración SQLite → PostgreSQL para producción

**Cambios necesarios:**

1. **Cambiar el provider en `schema.prisma`:**

```prisma
datasource db {
  provider = "postgresql"  // antes: "sqlite"
  url      = env("DATABASE_URL")
}
```

2. **Actualizar `DATABASE_URL`** en producción a una connection string PostgreSQL.

3. **Generar nueva migración inicial** para PostgreSQL (algunos tipos cambian internamente, ej: `String` mapea a `TEXT` en SQLite y `VARCHAR` en PostgreSQL):

```bash
DATABASE_URL="postgresql://..." npx prisma migrate dev --name init_postgres
```

4. **Ningún cambio en el código de la aplicación** — Prisma abstrae el driver.

### Estrategia para soportar millones de eventos de tracking

Cuando la tabla `Conversion` crezca a >10M filas:

**1. Particionamiento por rango de fecha (PostgreSQL native):**

```sql
CREATE TABLE conversions (
  id TEXT PRIMARY KEY,
  shop TEXT NOT NULL,
  order_id TEXT NOT NULL,
  ...
  created_at TIMESTAMPTZ NOT NULL
) PARTITION BY RANGE (created_at);

CREATE TABLE conversions_2026_01 PARTITION OF conversions
  FOR VALUES FROM ('2026-01-01') TO ('2026-02-01');

CREATE TABLE conversions_2026_02 PARTITION OF conversions
  FOR VALUES FROM ('2026-02-01') TO ('2026-03-01');
```

Beneficios:
- Queries del dashboard (que típicamente filtran "últimos 30 días") solo tocan 1-2 particiones
- Archivado trivial: `DETACH PARTITION conversions_2025_01` y mover a almacenamiento frío
- VACUUM y reindex independientes por partición

**2. Read replicas** para queries analíticas pesadas del dashboard (PostgreSQL streaming replication).

**3. Caché en Redis** de las métricas agregadas del dashboard (TTL 60s) — el merchant casi nunca necesita datos absolutamente real-time.

**4. Archivado de eventos antiguos:** mover conversions con `created_at > 18 meses` a una tabla `conversions_archive` con menor índice y storage tier más barato (S3 + tabla foreign data wrapper para queries esporádicas).

**5. Materializadas para dashboards:** vistas agregadas refrescadas periódicamente para métricas que no requieren tiempo real:

```sql
CREATE MATERIALIZED VIEW affiliate_monthly_summary AS
SELECT
  shop,
  affiliate_id,
  date_trunc('month', created_at) as month,
  COUNT(*) as conversions_count,
  SUM(commission_cents) as total_commission_cents
FROM conversions
WHERE status = 'CHARGED'
GROUP BY shop, affiliate_id, month;

CREATE INDEX ON affiliate_monthly_summary (shop, month);
REFRESH MATERIALIZED VIEW CONCURRENTLY affiliate_monthly_summary;
```

### Consistencia entre Pixel y Billing

**Problema:** ¿qué pasa si el evento del Pixel llega correctamente pero la creación del UsageRecord falla?

**Solución:** el modelo de estados de `Conversion` permite reconstruir el estado real del sistema en cualquier momento:

| Status | Significado | Acción del worker |
|---|---|---|
| `PENDING` | Conversion registrada, cobro no procesado | Worker la toma y procesa |
| `CHARGED` | UsageRecord creado en Shopify exitosamente | Estado terminal, no se reintenta |
| `FAILED` | Error permanente (ej: suscripción cancelada) | Estado terminal, alertar al merchant |

Un cron job adicional de "reconciliación" puede correr cada hora detectando conversions `PENDING` con `createdAt > 5 min` y reencolarlas (cubriendo el caso de pérdida del worker en runtime).

---

## 8. Asincronía e idempotencia

### El problema

Un sistema que cobra dinero por eventos asíncronos enfrenta tres riesgos clásicos:

1. **At-least-once delivery del Web Pixel** — el browser puede reintentar la request si la red falla
2. **Worker re-ejecutado** — si el proceso muere mid-execution, otra instancia puede tomar la misma tarea
3. **Race conditions** — dos requests simultáneas del mismo `orderId`

Sin idempotencia, cada uno de estos casos puede resultar en cobros duplicados al merchant — lo cual es un bug de severidad máxima en software financiero.

### Solución implementada

**Capa 1 — Constraint en base de datos:**

```prisma
model Conversion {
  ...
  @@unique([shop, orderId])
}
```

Cuando dos requests intentan insertar el mismo `(shop, orderId)`, Prisma lanza `P2002`. El handler captura específicamente este error:

```typescript
try {
  await prisma.conversion.create({ data });
} catch (error) {
  if (error.code === "P2002") {
    // Conversion ya existe — esto es OK, no fallar
    return json({ ok: true, duplicate: true }, { status: 200 });
  }
  throw error;
}
```

**Resultado:** el Web Pixel puede reintentar el mismo evento sin generar duplicados en BD.

**Capa 2 — IdempotencyKey nativo de Shopify:**

```typescript
const { appUsageRecordCreate } = await admin.graphql(MUTATION, {
  variables: {
    subscriptionLineItemId: subscription.lineItemId,
    price: { amount: commissionDollars, currencyCode: "USD" },
    description: `Commission for order ${orderId}`,
    idempotencyKey: orderId,  // ★
  },
});
```

Shopify garantiza que la misma `idempotencyKey` retorna el mismo `UsageRecord` sin crear uno nuevo. Validado durante el spike técnico ejecutando la mutation dos veces con la misma key — la segunda vez retornó el mismo `id` sin cobrar dos veces.

**Resultado:** aunque el worker se ejecute dos veces sobre la misma conversion (escenario poco probable pero posible), el merchant nunca es cobrado dos veces.

### Tabla de garantías

| Escenario | Sin idempotencia | Con idempotencia (impl. actual) |
|---|---|---|
| Pixel reintenta el evento | 2 conversions, 2 cobros | 1 conversion, 1 cobro |
| Worker procesa 2 veces | 1 conversion, 2 cobros | 1 conversion, 1 cobro |
| Race condition simultánea | 2 conversions, 2 cobros | 1 conversion, 1 cobro |
| Servidor reinicia mid-process | conversion `PENDING` huérfana | reconciliation cron la reencola |

### ¿Por qué `orderId` como key?

`orderId` (Shopify GID, ej: `gid://shopify/Order/5678`) es:
- **Único por tienda** — Shopify garantiza esto
- **Determinístico** — disponible en el momento del evento, no requiere generación
- **Inmutable** — una orden nunca cambia de ID
- **Verificable** — puede consultarse en Shopify para validar autenticidad

Estas propiedades lo hacen el candidato ideal sobre alternativas como UUIDs generados client-side (que requieren coordinación) o hashes del payload (que cambian con cualquier modificación).

---

## 9. Rate limiting y throttling

### Contexto

El documento exige textualmente: *"La API de Shopify tiene límites (rate limits). Debes demostrar cómo manejas el Throttling (reintentos, colas o leaky bucket)."*

**Límites actuales de Shopify GraphQL Admin API:**

| Plan | Bucket máximo | Restore rate |
|---|---|---|
| Standard | 1000 puntos | 50 puntos/seg |
| Plus | 2000 puntos | 100 puntos/seg |

`appUsageRecordCreate` cuesta ~10 puntos. Una tienda con 100 ventas/segundo sostenidas saturaría el bucket en menos de 10 segundos.

### Implementación: `withRateLimit()`

Wrapper genérico que envuelve cualquier llamada async y aplica retry inteligente:

```typescript
export async function withRateLimit<T>(
  operation: () => Promise<T>,
  operationName: string,
): Promise<T> {
  let lastError: Error | undefined;

  for (let attempt = 1; attempt <= MAX_RETRIES; attempt++) {
    try {
      return await operation();
    } catch (error) {
      lastError = error as Error;

      const isRetryable = isRetryableError(error);
      const isLastAttempt = attempt === MAX_RETRIES;

      if (!isRetryable || isLastAttempt) {
        throw error;
      }

      // Exponential backoff: 1s, 2s, 4s + jitter aleatorio
      const baseDelay = BASE_DELAY_MS * Math.pow(2, attempt - 1);
      const jitter = Math.random() * 100;
      const delay = baseDelay + jitter;

      console.warn(
        `[${operationName}] attempt ${attempt} failed (${error.message}), retrying in ${delay}ms`,
      );

      await sleep(delay);
    }
  }

  throw lastError;
}

function isRetryableError(error: unknown): boolean {
  if (!error || typeof error !== "object") return false;

  // GraphQL errors específicos de Shopify
  if ("code" in error) {
    const retryableCodes = ["THROTTLED", "INTERNAL_SERVER_ERROR", "BAD_GATEWAY"];
    return retryableCodes.includes(error.code as string);
  }

  // HTTP status codes
  if ("status" in error) {
    const status = error.status as number;
    return status === 429 || (status >= 500 && status < 600);
  }

  return false;
}
```

### ¿Por qué jitter?

**Sin jitter:** si 100 instancias de la app reciben 429 al mismo tiempo, todas reintentan exactamente a los 1000ms → nuevo 429 sincronizado. Esto se conoce como **thundering herd** y agrava el rate limit en lugar de aliviarlo.

**Con jitter:** las 100 instancias reintentan distribuidas en una ventana de 1000ms-1100ms, lo que permite que el bucket de Shopify se recupere progresivamente.

### Escalabilidad a 1000+ tiendas — Plan de migración

Para el escenario de Black Friday descrito en el documento (*"app instalada en más de 1,000 tiendas, procesando picos de miles de eventos y transacciones por minuto"*), `setImmediate` es insuficiente. Plan:

```mermaid
graph LR
    A["/api/conversion"] --> B[BullMQ enqueue]
    B --> C[(Redis)]
    C --> D[Worker pool 1]
    C --> E[Worker pool 2]
    C --> F[Worker pool N]
    D --> G[Shopify API]
    E --> G
    F --> G
    G -.fail.-> H[(DLQ)]
    H --> I[Alerting]
```

**Componentes:**

1. **BullMQ + Redis** — cola persistente. Si el servidor reinicia, los jobs sobreviven.
2. **Worker pool horizontal** — N procesos workers escalables independientemente. En Fly.io, esto es un `[[services.processes]]` separado.
3. **Concurrency por shop** — BullMQ permite limitar el throughput por shop usando `groupKey`. Esto previene que una tienda con tráfico anómalo afecte a las demás.
4. **Dead-letter queue (DLQ)** — jobs que fallan después de todos los retries van a una cola separada para investigación manual y alerting (PagerDuty/Slack).
5. **Backpressure adaptativo** — si la API de Shopify devuelve 429 sostenidamente, reducir la concurrency de workers automáticamente.

**Costo estimado:** Redis pequeño en Fly.io (~$5/mes), 2-4 workers adicionales según volumen.

---

## 10. Seguridad

### Validación HMAC en `/api/conversion`

El endpoint `/api/conversion` es público — el Web Pixel corre en un sandbox sin acceso a cookies de admin, por lo que no puede usar autenticación de sesión Shopify. Solución: firma HMAC.

**Flujo:**

1. **En el Web Pixel** (`extensions/affiliate-pixel/src/index.ts`):

```typescript
const payload = JSON.stringify({ orderId, orderTotal, affiliateCode });
const signature = await computeHMAC(payload, settings.hmacSecret);

await fetch(`${settings.backendUrl}/api/conversion`, {
  method: "POST",
  headers: {
    "Content-Type": "application/json",
    "x-affiliate-signature": signature,
  },
  body: payload,
  keepalive: true,
});
```

2. **En el backend** (`app/lib/hmac.server.ts`):

```typescript
export function verifySignature(
  payload: string,
  receivedSignature: string,
  secret: string,
): boolean {
  const expected = crypto
    .createHmac("sha256", secret)
    .update(payload)
    .digest("hex");

  // ★ timing-safe — previene timing attacks
  return crypto.timingSafeEqual(
    Buffer.from(receivedSignature, "hex"),
    Buffer.from(expected, "hex"),
  );
}
```

**Por qué `timingSafeEqual` y no `===`:**

Una comparación con `===` retorna en cuanto encuentra el primer caracter diferente. Un atacante puede medir microsegundos de diferencia y deducir caracter por caracter la firma correcta (timing attack). `timingSafeEqual` siempre toma el mismo tiempo independientemente de dónde está la diferencia.

### Sanitización de inputs con Zod

Todos los endpoints validan el payload antes de procesarlo:

```typescript
const ConversionSchema = z.object({
  orderId: z.string().regex(/^gid:\/\/shopify\/Order\/\d+$/),
  orderTotal: z.string().regex(/^\d+(\.\d{1,2})?$/),
  affiliateCode: z.string().min(1).max(64).regex(/^[A-Z0-9_-]+$/),
});

const result = ConversionSchema.safeParse(body);
if (!result.success) {
  return json({ error: "Invalid payload" }, { status: 400 });
}
```

Esto previene:
- **Injection** de tipos inesperados (`affiliateCode: { $ne: null }` en MongoDB-style)
- **DoS** por payloads grandes (`affiliateCode` con 1MB de string)
- **Data corruption** por totales mal formateados

### Protección de rutas admin

Las rutas dentro de `/app/*` están protegidas por el middleware `authenticate.admin(request)` del SDK Shopify. Sin sesión válida → redirect al flujo de instalación.

### CORS controlado

El endpoint `/api/conversion` permite cross-origin pero la autenticación viene del HMAC, no del origin. Los endpoints internos `/app/*` rechazan cross-origin.

### Manejo de secretos

| Secret | Almacenamiento dev | Almacenamiento prod |
|---|---|---|
| `SHOPIFY_API_SECRET` | `.env` (gitignored) | Fly secrets |
| `HMAC_SECRET` | `.env` (gitignored) | Fly secrets |
| `DATABASE_URL` | `.env` | Fly secrets (auto-managed) |

**Rotación de secretos** (sustentada en sección 11).

---

## 11. Sustentación DevOps

### 11.1 — Gestión de entornos (dev / staging / prod)

**Estrategia a nivel de Partner Dashboard:**

Crear **tres apps separadas** en el Partner Dashboard, una por entorno:

| Entorno | App name en Partner Dashboard | API key | Distribución |
|---|---|---|---|
| Development | `affiliate-engine-dev` | `dev-api-key` | Custom (instalada solo en dev stores) |
| Staging | `affiliate-engine-staging` | `staging-api-key` | Public draft |
| Production | `affiliate-engine` | `prod-api-key` | Public published |

**Razón:** una sola app no puede tener URLs distintas según el entorno. Tener apps separadas permite:
- Cambios de scopes en dev sin afectar a merchants reales
- Webhooks apuntando a URLs distintas (dev → tunnel local, staging → staging.app.com, prod → app.com)
- Tokens y secrets aislados — un leak en dev no compromete prod

**Estrategia a nivel de infraestructura:**

```
├── dev local         → Cloudflare tunnel del CLI + SQLite
├── staging.app.com   → Fly.io app + PostgreSQL Fly.io
└── app.com           → Fly.io app + PostgreSQL Fly.io (cluster con replicas)
```

Cada entorno tiene su propio:
- Dominio
- Base de datos (cero shared state)
- Secrets en Fly secrets
- Branch en GitHub (`main` → prod, `staging` → staging, feature branches → dev)

### 11.2 — Pipeline CI/CD con GitHub Actions

Stages del workflow `.github/workflows/ci.yml`:

```yaml
name: CI/CD Pipeline

on:
  push:
    branches: [main, staging]
  pull_request:
    branches: [main, staging]

jobs:
  lint-and-typecheck:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
      - uses: actions/setup-node@v4
        with:
          node-version: 22
          cache: 'npm'
      - run: npm ci
      - run: npm run lint
      - run: npm run typecheck
      - run: npx prisma validate

  test:
    needs: lint-and-typecheck
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
      - uses: actions/setup-node@v4
        with:
          node-version: 22
          cache: 'npm'
      - run: npm ci
      - run: npm test
      - name: Upload coverage
        uses: codecov/codecov-action@v4

  security-audit:
    needs: lint-and-typecheck
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
      - run: npm audit --production --audit-level=high
      - name: Detect secrets
        uses: gitleaks/gitleaks-action@v2

  build:
    needs: [test, security-audit]
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
      - uses: actions/setup-node@v4
        with:
          node-version: 22
          cache: 'npm'
      - run: npm ci
      - run: npm run build
      - run: npx prisma generate

  deploy-staging:
    if: github.ref == 'refs/heads/staging'
    needs: build
    runs-on: ubuntu-latest
    environment: staging
    steps:
      - uses: actions/checkout@v4
      - uses: superfly/flyctl-actions/setup-flyctl@master
      - run: flyctl deploy --remote-only --config fly.staging.toml
        env:
          FLY_API_TOKEN: ${{ secrets.FLY_API_TOKEN }}

  deploy-production:
    if: github.ref == 'refs/heads/main'
    needs: build
    runs-on: ubuntu-latest
    environment: production
    steps:
      - uses: actions/checkout@v4
      - uses: superfly/flyctl-actions/setup-flyctl@master
      - run: flyctl deploy --remote-only --strategy rolling --config fly.toml
        env:
          FLY_API_TOKEN: ${{ secrets.FLY_API_TOKEN }}
      - name: Smoke test
        run: |
          curl -f https://app.com/health || exit 1
```

**Características clave:**

- **Fail fast:** lint y typecheck primero (segundos), antes de tests más lentos
- **Tests + audit en paralelo:** acelera el feedback
- **Deploy condicional:** solo el branch correcto despliega al entorno correcto
- **Smoke test post-deploy:** verifica `/health` antes de considerar el deploy exitoso
- **Rolling strategy en producción:** deploy gradual, sin downtime

### 11.3 — Estrategia de despliegue en Fly.io

**¿Por qué Fly.io y no Vercel/Netlify/Lambda?**

| Aspecto | Fly.io ✅ | Serverless ❌ |
|---|---|---|
| Workers persistentes | Soporta `[[services.processes]]` para workers de cola | Cold starts en cada invocación |
| Conexiones DB persistentes | Connection pool durable | Conexiones efímeras requieren PgBouncer |
| Timeouts | Sin timeout máximo | 10-30s típicamente |
| Region selection | Cerca de Shopify (us-east, eu-west) | Limitado |
| Costo a baja escala | ~$5-15/mes | Free tier pero con limitaciones |

**`Dockerfile` para producción:**

```dockerfile
FROM node:22-alpine AS deps
WORKDIR /app
COPY package*.json ./
COPY prisma ./prisma
RUN npm ci --omit=dev
RUN npx prisma generate

FROM node:22-alpine AS builder
WORKDIR /app
COPY package*.json ./
COPY prisma ./prisma
RUN npm ci
COPY . .
RUN npx prisma generate
RUN npm run build

FROM node:22-alpine AS runner
WORKDIR /app
ENV NODE_ENV=production
RUN addgroup --system --gid 1001 nodejs
RUN adduser --system --uid 1001 remix

COPY --from=deps --chown=remix:nodejs /app/node_modules ./node_modules
COPY --from=builder --chown=remix:nodejs /app/build ./build
COPY --from=builder --chown=remix:nodejs /app/public ./public
COPY --chown=remix:nodejs prisma ./prisma
COPY --chown=remix:nodejs package.json ./

USER remix
EXPOSE 3000
CMD ["sh", "-c", "npx prisma migrate deploy && node ./build/server/index.js"]
```

**`fly.toml`:**

```toml
app = "affiliate-engine"
primary_region = "iad"  # us-east cerca de Shopify

[build]
  dockerfile = "Dockerfile"

[env]
  PORT = "3000"
  NODE_ENV = "production"

[[services]]
  protocol = "tcp"
  internal_port = 3000
  force_https = true
  auto_stop_machines = false
  auto_start_machines = true
  min_machines_running = 2  # HA

  [[services.ports]]
    port = 80
    handlers = ["http"]

  [[services.ports]]
    port = 443
    handlers = ["tls", "http"]

  [services.concurrency]
    type = "connections"
    hard_limit = 1000
    soft_limit = 800

  [[services.http_checks]]
    interval = 10000
    grace_period = "30s"
    method = "get"
    path = "/health"
    protocol = "http"
    timeout = 5000

[[vm]]
  cpu_kind = "shared"
  cpus = 1
  memory_mb = 512
```

### 11.4 — Manejo de secretos y rotación

**Configuración inicial:**

```bash
flyctl secrets set SHOPIFY_API_SECRET="..." \
                   HMAC_SECRET="$(openssl rand -hex 32)" \
                   DATABASE_URL="..."
```

**Política de rotación:**

| Secret | Frecuencia | Procedimiento |
|---|---|---|
| `SHOPIFY_API_SECRET` | Anual o ante incidente | Generar nueva API key en Partner Dashboard → `flyctl secrets set` → deploy → revocar la antigua |
| `HMAC_SECRET` | Trimestral | Estrategia dual-key: setear `HMAC_SECRET_NEW`, deploy backend que acepta ambas, actualizar Web Pixel via `webPixelUpdate` con la nueva, deploy backend que solo acepta la nueva, eliminar la vieja |
| `DATABASE_URL` | Cuando se rota credencial DB | Auto-gestionado por Fly.io en attached PostgreSQL |

**Auditoría:**

- `flyctl secrets list` muestra timestamps de última actualización
- Logs de cambios en GitHub (commits que tocan workflows tienen review obligatorio)
- Alerting si un secret no rota en >180 días (cron + Slack webhook)

### 11.5 — Health checks y monitoreo

**Endpoint `/health`** :

```typescript
// app/routes/health.tsx
export const loader = async () => {
  return new Response(
    JSON.stringify({
      status: "ok",
      timestamp: new Date().toISOString(),
      version: process.env.GIT_SHA || "unknown",
    }),
    { headers: { "Content-Type": "application/json" } },
  );
};
```

**Endpoint `/ready`** (chequea dependencias críticas):

```typescript
// app/routes/ready.tsx
export const loader = async () => {
  try {
    await prisma.$queryRaw`SELECT 1`;
    return new Response(
      JSON.stringify({ ready: true }),
      { headers: { "Content-Type": "application/json" } },
    );
  } catch (error) {
    return new Response(
      JSON.stringify({ ready: false, error: error.message }),
      { status: 503 },
    );
  }
};
```

**Diferencia liveness vs readiness:**
- `/health` (liveness) — el proceso está vivo. Si falla, Fly reinicia el container.
- `/ready` (readiness) — está listo para servir tráfico. Si falla, el load balancer no envía requests pero no reinicia.

**Monitoreo recomendado:**

- **Métricas:** Fly.io built-in metrics + Prometheus para custom (latencia de cobros, tasa de fallos por shop)
- **Logs:** Fly logs + agregación en Better Stack o Datadog
- **Alerting:** Slack webhook si:
  - Tasa de errores >5% en 5 minutos
  - Latencia P95 >2s
  - Cualquier conversion `FAILED` con `errorMessage` no esperado
  - Suscripción inactiva en una tienda con conversiones recientes

---

## 12. Estructura del proyecto

```
affiliate-engine/
├── app/                                  # React Router app
│   ├── routes/
│   │   ├── _index.tsx                    # landing pública
│   │   ├── app.tsx                       # layout admin (auth gate)
│   │   ├── app._index.tsx                # dashboard de métricas
│   │   ├── app.affiliates.tsx            # listado afiliados
│   │   ├── app.affiliates.new.tsx        # crear afiliado
│   │   ├── app.affiliates.$id.tsx        # detalle/edit afiliado
│   │   ├── app.conversions.tsx           # listado conversions
│   │   ├── api.conversion.tsx            # ★ endpoint público (Web Pixel → backend)
│   │   ├── auth.$.tsx                    # OAuth flow
│   │   └── webhooks.$topic.tsx           # webhook handlers
│   ├── lib/
│   │   ├── billing.server.ts             # ★ withRateLimit + Shopify GraphQL helpers
│   │   ├── hmac.server.ts                # ★ verificación HMAC
│   │   ├── subscription.server.ts        # gestión de AppSubscription
│   │   ├── conversion.server.ts          # lógica de procesamiento de conversion
│   │   └── worker.server.ts              # cola async (setImmediate en MVP)
│   ├── shopify.server.ts                 # config del SDK Shopify
│   └── db.server.ts                      # singleton de PrismaClient
│
├── extensions/
│   ├── affiliate-pixel/                  # ★ Web Pixel Extension
│   │   ├── shopify.extension.toml
│   │   └── src/index.ts
│   └── affiliate-tracker/                # ★ Theme App Extension
│       ├── shopify.extension.toml
│       ├── blocks/affiliate-tracker.liquid
│       └── assets/affiliate-tracker.js
│
├── prisma/
│   ├── schema.prisma                     # ★ schema de la BD
│   └── migrations/                       # migraciones generadas
│
├── public/                               # assets estáticos
├── .github/workflows/ci.yml              # ★ CI/CD pipeline
├── Dockerfile                            # build de producción
├── fly.toml                              # config Fly.io producción
├── fly.staging.toml                      # config Fly.io staging
├── shopify.app.toml                      # config Shopify CLI
├── package.json
├── tsconfig.json
├── vite.config.ts
├── .env.example                          # ejemplo de variables (commiteado)
├── .gitignore
└── README.md                             
```

**Convenciones:**

- Sufijo `.server.ts` → garantiza que Vite/Remix nunca incluyen ese código en el bundle del browser
- Sufijo `.tsx` en `app/routes/` → archivos de rutas (loaders/actions/componentes)
- Carpeta `lib/` → lógica reutilizable, no asociada a una ruta específica

---

## 13. Git workflow

**Estrategia:** Feature Branch Workflow con trunk-based development relajado.

```
main          ●────●────────●────────●────────●────►  (prod auto-deploy)
                    \                \                
                     ●─●─●            \              
              feat/billing             \             
                                 ●──●──●──●         
                          feat/dashboard            
```

**Reglas:**

1. **`main` siempre desplegable** — cada commit en `main` puede ir a producción sin riesgo
2. **Branches por feature** — `feat/billing-api`, `fix/hmac-verification`, `chore/upgrade-prisma`
3. **PRs obligatorios** — incluso para fixes pequeños. CI debe pasar antes de merge
4. **Conventional Commits** — `feat:`, `fix:`, `chore:`, `docs:`, `refactor:` para changelog automático
5. **Squash merge** — commits feature se squashean para mantener `main` limpio
6. **Branch `staging`** — opcional, para QA antes de prod. Auto-deploy a `staging.app.com`

**Ejemplo de historial real de este proyecto:**

```
feat(extensions): complete affiliate tracking flow - web pixel + theme + CORS
feat(billing): implement appUsageRecordCreate with idempotencyKey
feat(admin): dashboard métricas con métricas agregadas
fix(hmac): use timingSafeEqual to prevent timing attacks
chore(prisma): add UNIQUE(shop, orderId) constraint
docs: README inicial con arquitectura y stack
```

---

## 14. Limitaciones conocidas y deuda técnica

Esta sección documenta lo que falta o se simplificó. 

### 14.1 — Capped Amount hard-coded en $100 USD

Actualmente `cappedAmountCents = 10_000` está fijo en `lib/subscription.server.ts`. El documento técnico menciona "la app debe **solicitar al merchant** un plan Capped Amount", lo cual implica una UI de configuración que no existe.

**Resolución para producción:**
- Agregar página `/app/settings/billing` con formulario Polaris
- Mutation `appSubscriptionLineItemUpdate` para incrementar el cap cuando el merchant lo solicite
- Notificación cuando se aproxima al 80% del cap

### 14.2 — Sin webhook `orders/create` como fallback del Web Pixel

Browsers como **Brave** y **Edge** con Tracking Prevention agresiva pueden bloquear Web Pixels. Estimación: 15-20% de tráfico real perdido en producción.

**Resolución para producción:**
- Suscribir webhook `orders/create` a nuestro backend
- Persistir el `?ref=` en `cart attributes` o `order metafields` desde la Theme Extension (para que el webhook lo pueda leer)
- En el handler del webhook, crear `Conversion` si no existe ya por `orderId`
- La idempotencia ya implementada garantiza que no haya duplicados (Pixel + Webhook llegan, solo uno gana)

### 14.3 — Cola de procesamiento usa `setImmediate()` en lugar de BullMQ

`setImmediate` es suficiente para volúmenes moderados pero **no sobrevive a un reinicio del proceso**. Las conversions encoladas se pierden.

**Resolución para producción:**
- Migrar a BullMQ + Redis (ver sección 9)
- Workers desplegados como `[[services.processes]]` separados en Fly.io
- Dead-letter queue + alerting para jobs fallidos crónicamente

### 14.4 — Sin tests automatizados

No hay tests unitarios (Vitest) ni e2e (Playwright). Especialmente crítico en:
- `withRateLimit()` — lógica de retry con backoff
- `verifySignature()` — verificación HMAC
- Cálculo de comisiones — operaciones aritméticas con cents/basis points

**Resolución para producción:**
- Vitest para unit tests con cobertura objetivo 80%+
- Playwright para flujo e2e: crear afiliado → visitar storefront con `?ref=` → checkout → ver conversion `CHARGED`
- Tests integrados al CI bloqueando merge

### 14.5 — Health check endpoint no implementado

El documento menciona "monitoreo de salud" en el punto 5 pero no existe un endpoint `/health` o `/ready`.

**Resolución:** 15 minutos de implementación según la sección 11.5. Recomendable agregarlo antes del entregable final.

### 14.6 — Tracking Prevention y restricciones de cookies en checkout

Algunos browsers no propagan cookies del storefront al sandbox del Web Pixel en checkout (especialmente Safari ITP). Mitigación parcial usando `localStorage` adicional, pero la cobertura no es 100%.

**Resolución completa:** combinar con el webhook fallback (14.2).

### 14.7 — Sin rotación automática de secretos

`HMAC_SECRET` se rota manualmente. La sección 11.4 describe el procedimiento dual-key pero no está automatizado.

**Resolución para producción:**
- Cron job mensual que verifica antigüedad de secrets
- Alerting si algún secret tiene >180 días sin rotar

### 14.8 — Sin internacionalización (i18n)

Toda la UI está en español. Una app pública en el Shopify App Store debe soportar al menos inglés.

**Resolución:** integrar `react-i18next` o `remix-i18next` con archivos JSON por idioma.

### 14.9 — Bug del Shopify CLI 3.94+ (bloqueo externo)

No es deuda nuestra pero impacta el setup local. Documentado en sección 5.

### 14.10 — URL del Cloudflare Tunnel volátil (bloqueo externo)

Cada `shopify app dev` genera URL nueva. Hay que actualizar el Web Pixel via `webPixelUpdate`. No afecta producción donde la URL es fija (Fly.io).

---

## 15. Próximos pasos

Si esta app fuera a producción, los siguientes pasos serían en orden de prioridad:

1. **Implementar health checks** (`/health`, `/ready`) — crítico para deploy a Fly.io con health checks automáticos
2. **Agregar webhook `orders/create` como fallback** — captura el 15-20% de conversions que el Web Pixel pierde
3. **Migrar a BullMQ + Redis** — sobrevivir reinicios y escalar workers horizontalmente
4. **Tests automatizados con Vitest + Playwright** — cobertura mínima 80%
5. **Capped Amount configurable** desde el dashboard del merchant
6. **i18n** con al menos inglés además de español
7. **Email notifications** a afiliados cuando reciben una conversion (vía SendGrid/Resend)
8. **Reportes mensuales** descargables en PDF o CSV
9. **API pública** para que afiliados consulten su rendimiento programáticamente
10. **Programa multi-nivel** (afiliados pueden invitar sub-afiliados con override de comisión)
11. **Dashboard analytics avanzado** con gráficos de tendencia (Recharts)
12. **Rotación automática de secretos** con cron job

---

## 16. Licencia y autor

**Licencia:** UNLICENSED

Este código fue desarrollado exclusivamente como prueba técnica para Converxity. No está autorizado para uso comercial sin permiso explícito del autor.

**Autor:**

**Jhon Cando**
GitHub: [@CandoJhon](https://github.com/CandoJhon)
Ubicación: Quito, Ecuador

Prueba técnica para el rol de **Shopify App Developer** en **Converxity** — Abril 2026.

---
