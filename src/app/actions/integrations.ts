'use server'

import { z } from 'zod'
import { db } from '@/db/client'
import { marketplaceIntegrations } from '@/db/schema/integrations'
import { companies } from '@/db/schema/companies'
import { requireAuth } from '@/lib/session'
import { eq, and } from 'drizzle-orm'
import { revalidatePath } from 'next/cache'
import { marketplaceSyncQueue } from '@/workers/marketplace-sync'

const OttoIntegrationSchema = z.object({
  clientId: z.union([z.string(), z.null()]).optional().transform(v => v || ''),
  clientSecret: z.union([z.string(), z.null()]).optional().transform(v => v || ''),
  environment: z.enum(['production', 'sandbox']).default('production'),
  returnAddressCarrierId: z.union([z.string(), z.null()]).optional().transform(v => v || ''),
  connectionType: z.enum(['service_partner', 'private']).default('service_partner'),
}).superRefine((data, ctx) => {
  if (data.connectionType === 'private') {
    if (!data.clientId) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['clientId'],
        message: 'Client ID ist für eine Private App erforderlich.',
      })
    }
    if (!data.clientSecret) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['clientSecret'],
        message: 'Client Secret ist für eine Private App erforderlich.',
      })
    }
  }
})

export type IntegrationFormState =
  | { errors?: Record<string, string[]>; message?: string; success?: boolean }
  | undefined

export async function saveOttoIntegrationAction(
  _state: IntegrationFormState,
  formData: FormData
): Promise<IntegrationFormState> {
  const auth = await requireAuth()

  const validated = OttoIntegrationSchema.safeParse({
    clientId: formData.get('clientId'),
    clientSecret: formData.get('clientSecret'),
    environment: formData.get('environment'),
    returnAddressCarrierId: formData.get('returnAddressCarrierId'),
    connectionType: formData.get('connectionType'),
  })

  if (!validated.success) {
    return { errors: validated.error.flatten().fieldErrors }
  }

  const { clientId, clientSecret, environment, returnAddressCarrierId, connectionType } = validated.data

  const metadata = {
    ...(returnAddressCarrierId ? { returnAddressCarrierId } : {}),
    connectionType,
  }

  // Check if integration already exists (select existing credentials & metadata so we never wipe them)
  const [existing] = await db
    .select({
      id: marketplaceIntegrations.id,
      clientId: marketplaceIntegrations.clientId,
      clientSecret: marketplaceIntegrations.clientSecret,
      metadata: marketplaceIntegrations.metadata,
    })
    .from(marketplaceIntegrations)
    .where(
      and(
        eq(marketplaceIntegrations.companyId, auth.activeCompanyId),
        eq(marketplaceIntegrations.type, 'otto')
      )
    )
    .limit(1)

  if (existing) {
    const existingMetadata = (existing.metadata as Record<string, any>) || {}
    const nextMetadata = {
      ...existingMetadata,
      ...metadata,
      returnAddressCarrierId: returnAddressCarrierId || undefined,
    }
    await db
      .update(marketplaceIntegrations)
      .set({
        clientId: clientId || existing.clientId,
        clientSecret: clientSecret || existing.clientSecret,
        environment,
        metadata: nextMetadata,
        isActive: true,
        updatedAt: new Date(),
      })
      .where(eq(marketplaceIntegrations.id, existing.id))
  } else {
    await db
      .insert(marketplaceIntegrations)
      .values({
        companyId: auth.activeCompanyId,
        type: 'otto',
        clientId,
        clientSecret,
        environment,
        metadata,
      })
  }

  revalidatePath('/integrations')
  return { success: true, message: 'Otto.de Zugangsdaten wurden erfolgreich gespeichert!' }
}

const HermesIntegrationSchema = z.object({
  clientId: z.string().min(1, { message: 'Benutzername ist erforderlich.' }).trim(),
  clientSecret: z.string().trim().optional(), // Optional: keep existing if not changed
  hermesConfig: z.string().optional(), // JSON string from form
})

export async function saveHermesIntegrationAction(
  _state: IntegrationFormState,
  formData: FormData
): Promise<IntegrationFormState> {
  const auth = await requireAuth()

  const validated = HermesIntegrationSchema.safeParse({
    clientId: formData.get('clientId'),
    clientSecret: formData.get('clientSecret'),
    hermesConfig: formData.get('hermesConfig'),
  })

  if (!validated.success) {
    return { errors: validated.error.flatten().fieldErrors }
  }

  const { clientId, clientSecret, hermesConfig } = validated.data
  const metadata = hermesConfig ? JSON.parse(hermesConfig) : null

  const [existing] = await db
    .select({ 
      id: marketplaceIntegrations.id, 
      clientSecret: marketplaceIntegrations.clientSecret,
      metadata: marketplaceIntegrations.metadata
    })
    .from(marketplaceIntegrations)
    .where(
      and(
        eq(marketplaceIntegrations.companyId, auth.activeCompanyId),
        eq(marketplaceIntegrations.type, 'hermes')
      )
    )
    .limit(1)

  // Use the new password if provided, otherwise keep the existing one from the DB
  const finalSecret = (clientSecret && clientSecret.length > 0) ? clientSecret : existing?.clientSecret

  if (!finalSecret) {
    return { errors: { clientSecret: ['Passwort ist erforderlich (noch kein Passwort gespeichert).'] } }
  }

  if (existing) {
    await db
      .update(marketplaceIntegrations)
      .set({ 
        clientId, 
        clientSecret: finalSecret, 
        metadata: metadata ?? existing.metadata,
        isActive: true,
        updatedAt: new Date() 
      })
      .where(eq(marketplaceIntegrations.id, existing.id))
  } else {
    await db
      .insert(marketplaceIntegrations)
      .values({
        companyId: auth.activeCompanyId,
        type: 'hermes',
        clientId,
        clientSecret: finalSecret,
        metadata: metadata
      })
  }

  revalidatePath('/integrations')
  return { success: true, message: 'Hermes Zugangsdaten wurden erfolgreich gespeichert!' }
}

const MiraklIntegrationSchema = z.object({
  id: z.string().uuid().optional().nullable(),
  type: z.enum(['mirakl_decathlon', 'mirakl_decathlon_eu', 'mirakl_mediamarkt', 'mirakl_custom']),
  customName: z.string().optional().nullable(),
  clientId: z.string().min(1, { message: 'API-Key/Client ID ist erforderlich.' }).trim(),
  clientSecret: z.string().trim().nullable().optional(),
  environment: z.string().url({ message: 'Bitte gib eine gültige API URL an (inkl. https://).' }).trim(),
  apiKey: z.string().nullable().optional(),
  shopId: z.string().trim().nullable().optional(),
})

export async function saveMiraklIntegrationAction(
  _state: IntegrationFormState,
  formData: FormData
): Promise<IntegrationFormState> {
  const auth = await requireAuth()

  const validated = MiraklIntegrationSchema.safeParse({
    id: formData.get('id'),
    type: formData.get('type'),
    customName: formData.get('customName'),
    clientId: formData.get('clientId'),
    clientSecret: formData.get('clientSecret') || undefined,
    environment: formData.get('environment'),
    apiKey: formData.get('apiKey') || undefined,
    shopId: formData.get('shopId'),
  })

  if (!validated.success) {
    return { errors: validated.error.flatten().fieldErrors }
  }

  const { id, type, customName, clientId, clientSecret, environment, apiKey, shopId } = validated.data

  let existing = null

  if (id) {
    const [found] = await db
      .select({ id: marketplaceIntegrations.id })
      .from(marketplaceIntegrations)
      .where(
        and(
          eq(marketplaceIntegrations.companyId, auth.activeCompanyId),
          eq(marketplaceIntegrations.id, id)
        )
      )
      .limit(1)
    existing = found
  } else if (type !== 'mirakl_custom') {
    const [found] = await db
      .select({ id: marketplaceIntegrations.id })
      .from(marketplaceIntegrations)
      .where(
        and(
          eq(marketplaceIntegrations.companyId, auth.activeCompanyId),
          eq(marketplaceIntegrations.type, type as any)
        )
      )
      .limit(1)
    existing = found
  }

  const metadata: Record<string, any> = {}
  if (type === 'mirakl_custom') {
    metadata.customName = customName || 'Unbenannter Marktplatz'
  }
  if (shopId) {
    metadata.shopId = shopId
  }
  const finalMetadata = Object.keys(metadata).length > 0 ? metadata : null

  if (existing) {
    await db
      .update(marketplaceIntegrations)
      .set({ clientId, clientSecret, environment, apiKey, metadata: finalMetadata,isActive: true, updatedAt: new Date() })
      .where(eq(marketplaceIntegrations.id, existing.id))
  } else {
    await db
      .insert(marketplaceIntegrations)
      .values({
        companyId: auth.activeCompanyId,
        type: type as any,
        clientId,
        clientSecret,
        environment,
        apiKey,
        metadata: finalMetadata,
      })
  }

  revalidatePath('/integrations')
  return { success: true, message: 'Mirakl Zugangsdaten wurden erfolgreich gespeichert!' }
}

const AmazonIntegrationSchema = z.object({
  sellerId: z.string().min(1, { message: 'Seller ID ist erforderlich.' }).trim(),
  clientId: z.string().min(1, { message: 'Client ID ist erforderlich.' }).trim(),
  clientSecret: z.string().min(1, { message: 'Client Secret ist erforderlich.' }).trim(),
  refreshToken: z.string().min(1, { message: 'Refresh Token ist erforderlich.' }).trim(),
})

export async function saveAmazonIntegrationAction(
  _state: IntegrationFormState,
  formData: FormData
): Promise<IntegrationFormState> {
  const auth = await requireAuth()

  const validated = AmazonIntegrationSchema.safeParse({
    sellerId: formData.get('sellerId'),
    clientId: formData.get('clientId'),
    clientSecret: formData.get('clientSecret'),
    refreshToken: formData.get('refreshToken'),
  })

  if (!validated.success) {
    return { errors: validated.error.flatten().fieldErrors }
  }

  const { sellerId, clientId, clientSecret, refreshToken } = validated.data

  const [existing] = await db
    .select({ id: marketplaceIntegrations.id })
    .from(marketplaceIntegrations)
    .where(
      and(
        eq(marketplaceIntegrations.companyId, auth.activeCompanyId),
        eq(marketplaceIntegrations.type, 'amazon')
      )
    )
    .limit(1)

  if (existing) {
    await db
      .update(marketplaceIntegrations)
      .set({ sellerId, clientId, clientSecret, refreshToken, isActive: true, updatedAt: new Date() })
      .where(eq(marketplaceIntegrations.id, existing.id))
  } else {
    await db
      .insert(marketplaceIntegrations)
      .values({
        companyId: auth.activeCompanyId,
        type: 'amazon',
        sellerId,
        clientId,
        clientSecret,
        refreshToken,
      })
  }

  revalidatePath('/integrations')
  return { success: true, message: 'Amazon Zugangsdaten wurden erfolgreich gespeichert!' }
}

export async function saveDhlIntegrationAction(
  _state: IntegrationFormState,
  formData: FormData
): Promise<IntegrationFormState> {
  const auth = await requireAuth()

  const raw = formData.get('dhlConfig')
  if (!raw || typeof raw !== 'string') {
    return { success: false, message: 'Ungültige Konfiguration.' }
  }

  let config: unknown
  try {
    config = JSON.parse(raw)
  } catch {
    return { success: false, message: 'Konfiguration konnte nicht gelesen werden.' }
  }

  const [existing] = await db
    .select({ id: marketplaceIntegrations.id })
    .from(marketplaceIntegrations)
    .where(
      and(
        eq(marketplaceIntegrations.companyId, auth.activeCompanyId),
        eq(marketplaceIntegrations.type, 'dhl')
      )
    )
    .limit(1)

  if (existing) {
    await db
      .update(marketplaceIntegrations)
      .set({ metadata: config,isActive: true, updatedAt: new Date() })
      .where(eq(marketplaceIntegrations.id, existing.id))
  } else {
    await db
      .insert(marketplaceIntegrations)
      .values({
        companyId: auth.activeCompanyId,
        type: 'dhl',
        metadata: config,
      })
  }

  revalidatePath('/integrations')
  return { success: true, message: 'DHL Konfiguration wurde erfolgreich gespeichert!' }
}

export async function testDhlConnectionAction(credentials: {
  username?: string
  password?: string
  apiKey?: string
  environment?: 'production' | 'sandbox'
}): Promise<{ success: boolean; message: string }> {
  await requireAuth()

  const username = (credentials.username || '').trim()
  const password = (credentials.password || '').trim()
  const apiKey = (credentials.apiKey || '').trim() || process.env.DHL_API_KEY || ''
  const env = credentials.environment || 'production'

  if (!username || !password) {
    return { success: false, message: 'Bitte Benutzername und Passwort eingeben.' }
  }

  if (!apiKey) {
    return { success: false, message: 'DHL API-Key fehlt (weder im Formular noch serverseitig hinterlegt).' }
  }

  const baseUrl = env === 'sandbox'
    ? 'https://api-sandbox.dhl.com/parcel/de/shipping/v2'
    : 'https://api-eu.dhl.com/parcel/de/shipping/v2'

  const basicAuth = Buffer.from(`${username}:${password}`).toString('base64')

  try {
    const res = await fetch(`${baseUrl}/orders`, {
      method: 'GET',
      headers: {
        'Authorization': `Basic ${basicAuth}`,
        'dhl-api-key': apiKey,
        'Accept': 'application/json',
      },
    })

    if (res.status === 401 || res.status === 403) {
      return {
        success: false,
        message: 'Authentifizierung fehlgeschlagen (401/403). Bitte überprüfe Benutzername, Passwort und API-Key.'
      }
    }

    if (res.ok || res.status === 400 || res.status === 404 || res.status === 422) {
      return {
        success: true,
        message: 'Verbindung zu DHL Geschäftskundenversand erfolgreich hergestellt!'
      }
    }

    const text = await res.text()
    return {
      success: false,
      message: `DHL Rückmeldung (${res.status}): ${text.slice(0, 150)}`
    }
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : 'Unbekannter Fehler'
    return {
      success: false,
      message: `Netzwerkfehler bei der Verbindung zu DHL: ${msg}`
    }
  }
}

const ShopifyIntegrationSchema = z.object({
  environment: z.string().url({ message: 'Bitte gib eine gültige Shop URL an (inkl. https://).' }).trim(),
  clientId: z.string().min(1, { message: 'Client ID ist erforderlich.' }).trim(),
  clientSecret: z.string().min(1, { message: 'Client Secret ist erforderlich.' }).trim(),
})

export async function saveShopifyIntegrationAction(
  _state: IntegrationFormState,
  formData: FormData
): Promise<IntegrationFormState> {
  const auth = await requireAuth()

  const validated = ShopifyIntegrationSchema.safeParse({
    environment: formData.get('environment'),
    clientId: formData.get('clientId'),
    clientSecret: formData.get('clientSecret'),
  })

  if (!validated.success) {
    return { errors: validated.error.flatten().fieldErrors }
  }

  const { environment, clientId, clientSecret } = validated.data

  // Test connection before saving
  try {
    const { ShopifyAdapter } = await import('@/adapters/marketplace/shopify')
    const adapter = new ShopifyAdapter()
    // We need a dummy companyId or a way to pass credentials directly.
    // For now, let's just try to fetch a token using the credentials directly
    const shopUrl = environment.replace(/\/$/, '')
    const tokenRes = await fetch(`${shopUrl}/admin/oauth/access_token`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        client_id: clientId,
        client_secret: clientSecret,
        grant_type: 'client_credentials'
      })
    })

    if (!tokenRes.ok) {
      const errText = await tokenRes.text()
      return { 
        success: false, 
        message: `Verbindung zu Shopify fehlgeschlagen: ${tokenRes.status}. Prüfe Client ID und Secret. Antwort: ${errText}` 
      }
    }
  } catch (e: any) {
    return { success: false, message: `Fehler beim Testen der Verbindung: ${e.message}` }
  }

  const [existing] = await db
    .select({ id: marketplaceIntegrations.id })
    .from(marketplaceIntegrations)
    .where(
      and(
        eq(marketplaceIntegrations.companyId, auth.activeCompanyId),
        eq(marketplaceIntegrations.type, 'shopify')
      )
    )
    .limit(1)

  if (existing) {
    await db
      .update(marketplaceIntegrations)
      .set({ environment, clientId, clientSecret,isActive: true, updatedAt: new Date() })
      .where(eq(marketplaceIntegrations.id, existing.id))
  } else {
    await db
      .insert(marketplaceIntegrations)
      .values({
        companyId: auth.activeCompanyId,
        type: 'shopify',
        environment,
        clientId,
        clientSecret,
      })
  }

  revalidatePath('/integrations')
  return { success: true, message: 'Shopify Verbindung erfolgreich getestet und gespeichert!' }
}

const AboutYouIntegrationSchema = z.object({
  apiKey: z.string().min(1, { message: 'API-Key ist erforderlich.' }).trim(),
  environment: z.enum(['production', 'sandbox']).default('production'),
})

export async function saveAboutYouIntegrationAction(
  _state: IntegrationFormState,
  formData: FormData
): Promise<IntegrationFormState> {
  const auth = await requireAuth()

  const validated = AboutYouIntegrationSchema.safeParse({
    apiKey: formData.get('apiKey'),
    environment: formData.get('environment'),
  })

  if (!validated.success) {
    return { errors: validated.error.flatten().fieldErrors }
  }

  const { apiKey, environment } = validated.data

  const [existing] = await db
    .select({ id: marketplaceIntegrations.id })
    .from(marketplaceIntegrations)
    .where(
      and(
        eq(marketplaceIntegrations.companyId, auth.activeCompanyId),
        eq(marketplaceIntegrations.type, 'aboutyou')
      )
    )
    .limit(1)

  if (existing) {
    await db
      .update(marketplaceIntegrations)
      .set({ apiKey, environment,isActive: true, updatedAt: new Date() })
      .where(eq(marketplaceIntegrations.id, existing.id))
  } else {
    await db
      .insert(marketplaceIntegrations)
      .values({
        companyId: auth.activeCompanyId,
        type: 'aboutyou',
        apiKey,
        environment,
      })
  }

  revalidatePath('/integrations')
  return { success: true, message: 'About You Zugangsdaten wurden erfolgreich gespeichert!' }
}

const KauflandIntegrationSchema = z.object({
  clientId: z.string().min(1, { message: 'Client Key ist erforderlich.' }).trim(),
  clientSecret: z.string().min(1, { message: 'Secret Key ist erforderlich.' }).trim(),
  environment: z.enum(['production', 'sandbox']).default('production'),
})

export async function saveKauflandIntegrationAction(
  _state: IntegrationFormState,
  formData: FormData
): Promise<IntegrationFormState> {
  const auth = await requireAuth()

  const validated = KauflandIntegrationSchema.safeParse({
    clientId: formData.get('clientId'),
    clientSecret: formData.get('clientSecret'),
    environment: formData.get('environment'),
  })

  if (!validated.success) {
    return { errors: validated.error.flatten().fieldErrors }
  }

  const { clientId, clientSecret, environment } = validated.data

  const [existing] = await db
    .select({ id: marketplaceIntegrations.id })
    .from(marketplaceIntegrations)
    .where(
      and(
        eq(marketplaceIntegrations.companyId, auth.activeCompanyId),
        eq(marketplaceIntegrations.type, 'kaufland')
      )
    )
    .limit(1)

  if (existing) {
    await db
      .update(marketplaceIntegrations)
      .set({ clientId, clientSecret, environment,isActive: true, updatedAt: new Date() })
      .where(eq(marketplaceIntegrations.id, existing.id))
  } else {
    await db
      .insert(marketplaceIntegrations)
      .values({
        companyId: auth.activeCompanyId,
        type: 'kaufland',
        clientId,
        clientSecret,
        environment,
      })
  }

  revalidatePath('/integrations')
  return { success: true, message: 'Kaufland Zugangsdaten wurden erfolgreich gespeichert!' }
}



// ─── Etsy ───────────────────────────────────────────────────────────────
const EtsyIntegrationSchema = z.object({
  clientId: z.string().min(1, { message: 'Keystring (Client ID) ist erforderlich.' }).trim(),
  clientSecret: z.string().min(1, { message: 'Shared Secret (Client Secret) ist erforderlich.' }).trim(),
})

export async function saveEtsyIntegrationAction(
  _state: IntegrationFormState,
  formData: FormData
): Promise<IntegrationFormState> {
  const auth = await requireAuth()

  const validated = EtsyIntegrationSchema.safeParse({
    clientId: formData.get('clientId'),
    clientSecret: formData.get('clientSecret'),
  })

  if (!validated.success) {
    return { errors: validated.error.flatten().fieldErrors }
  }

  const { clientId, clientSecret } = validated.data

  const [existing] = await db
    .select({ id: marketplaceIntegrations.id })
    .from(marketplaceIntegrations)
    .where(
      and(
        eq(marketplaceIntegrations.companyId, auth.activeCompanyId),
        eq(marketplaceIntegrations.type, 'etsy')
      )
    )
    .limit(1)

  if (existing) {
    await db
      .update(marketplaceIntegrations)
      .set({ clientId, clientSecret,isActive: true, updatedAt: new Date() })
      .where(eq(marketplaceIntegrations.id, existing.id))
  } else {
    await db
      .insert(marketplaceIntegrations)
      .values({
        companyId: auth.activeCompanyId,
        type: 'etsy',
        clientId,
        clientSecret,
        environment: 'production',
      })
  }

  revalidatePath('/integrations')
  return { success: true, message: 'Etsy Zugangsdaten wurden erfolgreich gespeichert! Bitte autorisiere die App nun im nächsten Schritt.' }
}

// ─── WooCommerce ───────────────────────────────────────────────────────────────
const WooCommerceIntegrationSchema = z.object({
  environment: z.string().url({ message: 'Bitte gib eine gültige Shop URL an (inkl. https://).' }).trim(),
  clientId: z.string().min(1, { message: 'Consumer Key ist erforderlich.' }).trim(),
  clientSecret: z.string().min(1, { message: 'Consumer Secret ist erforderlich.' }).trim(),
})

export async function saveWooCommerceIntegrationAction(
  _state: IntegrationFormState,
  formData: FormData
): Promise<IntegrationFormState> {
  const auth = await requireAuth()

  const validated = WooCommerceIntegrationSchema.safeParse({
    environment: formData.get('environment'),
    clientId: formData.get('clientId'),
    clientSecret: formData.get('clientSecret'),
  })

  if (!validated.success) {
    return { errors: validated.error.flatten().fieldErrors }
  }

  const { environment, clientId, clientSecret } = validated.data
  const shopUrl = environment.replace(/\/$/, '')

  // Test connection: fetch a single order from WooCommerce REST API
  try {
    const credentials = Buffer.from(`${clientId}:${clientSecret}`).toString('base64')
    const testRes = await fetch(`${shopUrl}/wp-json/wc/v3/orders?per_page=1`, {
      method: 'GET',
      headers: {
        'Authorization': `Basic ${credentials}`,
        'Accept': 'application/json',
      },
    })

    if (!testRes.ok) {
      const errText = await testRes.text()
      return {
        success: false,
        message: `Verbindung zu WooCommerce fehlgeschlagen (${testRes.status}). Bitte Consumer Key und Secret prüfen. Antwort: ${errText.slice(0, 200)}`,
      }
    }
  } catch (e: any) {
    return { success: false, message: `Verbindungstest fehlgeschlagen: ${e.message}` }
  }

  const [existing] = await db
    .select({ id: marketplaceIntegrations.id })
    .from(marketplaceIntegrations)
    .where(
      and(
        eq(marketplaceIntegrations.companyId, auth.activeCompanyId),
        eq(marketplaceIntegrations.type, 'woocommerce')
      )
    )
    .limit(1)

  if (existing) {
    await db
      .update(marketplaceIntegrations)
      .set({ environment, clientId, clientSecret,isActive: true, updatedAt: new Date() })
      .where(eq(marketplaceIntegrations.id, existing.id))
  } else {
    await db
      .insert(marketplaceIntegrations)
      .values({
        companyId: auth.activeCompanyId,
        type: 'woocommerce',
        environment,
        clientId,
        clientSecret,
      })
  }

  revalidatePath('/integrations')
  return { success: true, message: 'WooCommerce Verbindung erfolgreich getestet und gespeichert!' }
}

// ─── Shopware 6 ────────────────────────────────────────────────────────────────
const ShopwareIntegrationSchema = z.object({
  environment: z.string().url({ message: 'Bitte gib eine gültige Shop URL an (inkl. https://).' }).trim(),
  clientId: z.string().min(1, { message: 'Access Key ID ist erforderlich.' }).trim(),
  clientSecret: z.string().min(1, { message: 'Secret Access Key ist erforderlich.' }).trim(),
})

export async function saveShopwareIntegrationAction(
  _state: IntegrationFormState,
  formData: FormData
): Promise<IntegrationFormState> {
  const auth = await requireAuth()

  const validated = ShopwareIntegrationSchema.safeParse({
    environment: formData.get('environment'),
    clientId: formData.get('clientId'),
    clientSecret: formData.get('clientSecret'),
  })

  if (!validated.success) {
    return { errors: validated.error.flatten().fieldErrors }
  }

  const { environment, clientId, clientSecret } = validated.data
  const shopUrl = environment.replace(/\/$/, '')

  // Test connection: obtain OAuth2 token from Shopware
  try {
    const tokenRes = await fetch(`${shopUrl}/api/oauth/token`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        grant_type: 'client_credentials',
        client_id: clientId,
        client_secret: clientSecret,
      }),
    })

    if (!tokenRes.ok) {
      const errText = await tokenRes.text()
      return {
        success: false,
        message: `Shopware Authentifizierung fehlgeschlagen (${tokenRes.status}). Bitte Access Key ID und Secret prüfen. Antwort: ${errText.slice(0, 200)}`,
      }
    }
  } catch (e: any) {
    return { success: false, message: `Verbindungstest fehlgeschlagen: ${e.message}` }
  }

  const [existing] = await db
    .select({ id: marketplaceIntegrations.id })
    .from(marketplaceIntegrations)
    .where(
      and(
        eq(marketplaceIntegrations.companyId, auth.activeCompanyId),
        eq(marketplaceIntegrations.type, 'shopware')
      )
    )
    .limit(1)

  if (existing) {
    await db
      .update(marketplaceIntegrations)
      .set({ environment, clientId, clientSecret,isActive: true, updatedAt: new Date() })
      .where(eq(marketplaceIntegrations.id, existing.id))
  } else {
    await db
      .insert(marketplaceIntegrations)
      .values({
        companyId: auth.activeCompanyId,
        type: 'shopware',
        environment,
        clientId,
        clientSecret,
      })
  }

  revalidatePath('/integrations')
  return { success: true, message: 'Shopware 6 Verbindung erfolgreich getestet und gespeichert!' }
}

import { generateIntervalTimes } from '@/lib/sync-schedule'

const SyncSettingsSchema = z.object({
  fetchOrdersDaily: z.boolean(),
  fetchOrdersScheduleMode: z.enum(['times', 'interval']).default('times'),
  fetchOrdersInterval: z.enum(['30', '60', '120']).default('60'),
  fetchOrdersBusinessHoursStart: z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/).default('08:00'),
  fetchOrdersBusinessHoursEnd: z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/).default('18:00'),
  fetchOrdersTimes: z
    .array(z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/, { message: 'Ungültiges Uhrzeitformat (HH:MM).' }))
    .min(1, { message: 'Mindestens eine Abrufzeit ist erforderlich.' }),
  fetchOrdersMarketplaces: z.array(z.string().uuid()),
  syncNotificationEmail: z.union([z.literal(''), z.string().email({ message: 'Ungültige E-Mail-Adresse.' })]).optional().transform(v => v === '' ? null : v),
})

export async function saveSyncSettingsAction(
  _state: IntegrationFormState,
  formData: FormData
): Promise<IntegrationFormState> {
  const auth = await requireAuth()

  const fetchOrdersDaily = formData.get('fetchOrdersDaily') === 'true'
  const fetchOrdersScheduleMode = ((formData.get('fetchOrdersScheduleMode') as string) || 'times') as 'times' | 'interval'
  const fetchOrdersInterval = ((formData.get('fetchOrdersInterval') as string) || '60') as '30' | '60' | '120'
  const fetchOrdersBusinessHoursStart = (formData.get('fetchOrdersBusinessHoursStart') as string) || '08:00'
  const fetchOrdersBusinessHoursEnd = (formData.get('fetchOrdersBusinessHoursEnd') as string) || '18:00'
  const fetchOrdersTimesRaw = (formData.get('fetchOrdersTimes') as string) || ''
  const fallbackTime = (formData.get('fetchOrdersTime') as string) || '03:00'
  const marketplacesListRaw = (formData.get('marketplacesList') as string) || '[]'
  const syncNotificationEmail = formData.get('syncNotificationEmail') as string | null

  let parsedTimes: string[] = []
  if (fetchOrdersScheduleMode === 'interval') {
    parsedTimes = generateIntervalTimes(
      parseInt(fetchOrdersInterval, 10),
      fetchOrdersBusinessHoursStart,
      fetchOrdersBusinessHoursEnd
    )
  } else if (fetchOrdersTimesRaw) {
    try {
      const parsed = JSON.parse(fetchOrdersTimesRaw)
      if (Array.isArray(parsed) && parsed.length > 0) {
        parsedTimes = parsed
      }
    } catch (e) {
      parsedTimes = [fallbackTime]
    }
  } else {
    parsedTimes = [fallbackTime]
  }

  // Deduplicate and sort chronologically
  const fetchOrdersTimes = Array.from(
    new Set(parsedTimes.map((t) => (typeof t === 'string' ? t.trim() : '')).filter(Boolean))
  ).sort()

  let fetchOrdersMarketplaces: string[] = []
  try {
    fetchOrdersMarketplaces = JSON.parse(marketplacesListRaw)
  } catch (rawErr) {
    return { success: false, message: 'Ungültige Marktplatzauswahl.' }
  }

  const validated = SyncSettingsSchema.safeParse({
    fetchOrdersDaily,
    fetchOrdersScheduleMode,
    fetchOrdersInterval,
    fetchOrdersBusinessHoursStart,
    fetchOrdersBusinessHoursEnd,
    fetchOrdersTimes,
    fetchOrdersMarketplaces,
    syncNotificationEmail,
  })

  if (!validated.success) {
    return { errors: validated.error.flatten().fieldErrors }
  }

  const data = validated.data
  const primaryTime = data.fetchOrdersTimes[0] || '03:00'

  // Update company config in the database
  await db
    .update(companies)
    .set({
      fetchOrdersDaily: data.fetchOrdersDaily,
      fetchOrdersScheduleMode: data.fetchOrdersScheduleMode,
      fetchOrdersInterval: data.fetchOrdersInterval,
      fetchOrdersBusinessHoursStart: data.fetchOrdersBusinessHoursStart,
      fetchOrdersBusinessHoursEnd: data.fetchOrdersBusinessHoursEnd,
      fetchOrdersTime: primaryTime,
      fetchOrdersTimes: data.fetchOrdersTimes,
      fetchOrdersMarketplaces: data.fetchOrdersMarketplaces,
      syncNotificationEmail: data.syncNotificationEmail,
      updatedAt: new Date(),
    })
    .where(eq(companies.id, auth.activeCompanyId))

  // Clean up any existing repeatable sync jobs in Redis for this company
  try {
    const repeatableJobs = await marketplaceSyncQueue.getRepeatableJobs()
    const client = await marketplaceSyncQueue.client
    for (const job of repeatableJobs) {
      const redisKey = `${marketplaceSyncQueue.toKey('repeat')}:${job.key}:${job.next}`
      const jobData = await client.hgetall(redisKey)
      let jobId: string | null = null
      let jobCompanyId: string | null = null
      if (jobData) {
        if (jobData.opts) {
          try {
            const opts = JSON.parse(jobData.opts)
            jobId = opts.repeat?.jobId || opts.jobId || null
          } catch (e) {}
        }
        if (jobData.data) {
          try {
            const d = JSON.parse(jobData.data)
            jobCompanyId = d.companyId || null
          } catch (e) {}
        }
      }

      const isForCompany =
        jobCompanyId === auth.activeCompanyId ||
        jobId === `daily-sync-${auth.activeCompanyId}` ||
        jobId?.startsWith(`daily-sync-${auth.activeCompanyId}-`)

      if (isForCompany) {
        await marketplaceSyncQueue.removeRepeatableByKey(job.key)
        console.log(`   - Cleared old repeatable sync job: ${jobId || job.key}`)
      }
    }

    // Also remove any existing delayed jobs created for this company's scheduled sync
    try {
      const delayedJobs = await marketplaceSyncQueue.getDelayed()
      for (const delayedJob of delayedJobs) {
        if (
          delayedJob.name === 'daily-marketplace-sync' &&
          delayedJob.data?.companyId === auth.activeCompanyId
        ) {
          await delayedJob.remove()
          console.log(`   - Removed old delayed job: ${delayedJob.id}`)
        }
      }
    } catch (e) {
      console.warn('[SyncSettingsAction] Could not clear delayed jobs:', e)
    }

    // Schedule the new repeatable jobs if daily fetching is enabled and at least one marketplace is selected
    if (data.fetchOrdersDaily && data.fetchOrdersMarketplaces.length > 0) {
      for (const time of data.fetchOrdersTimes) {
        const [hourStr, minuteStr] = time.split(':')
        const hour = parseInt(hourStr || '0', 10)
        const minute = parseInt(minuteStr || '0', 10)
        const cronPattern = `${minute} ${hour} * * *`
        const formattedHour = hour.toString().padStart(2, '0')
        const formattedMinute = minute.toString().padStart(2, '0')
        const jobId = `daily-sync-${auth.activeCompanyId}-${formattedHour}${formattedMinute}`

        await marketplaceSyncQueue.add(
          'daily-marketplace-sync',
          { companyId: auth.activeCompanyId },
          {
            jobId,
            repeat: {
              pattern: cronPattern,
              tz: 'Europe/Berlin',
            },
            removeOnComplete: true,
            attempts: 3,
            backoff: { type: 'exponential', delay: 5000 },
          }
        )
        console.log(`   - Scheduled daily sync at ${time} (Europe/Berlin) for company: ${auth.activeCompanyId}`)
      }
    }
  } catch (err: any) {
    console.error('[SyncSettingsAction] Failed to manage repeatable BullMQ jobs:', err)
    return { success: false, message: 'Einstellungen in DB gespeichert, aber Redis-Job konnte nicht konfiguriert werden.' }
  }

  revalidatePath('/integrations')
  return { success: true, message: 'Automatisierungseinstellungen wurden erfolgreich gespeichert!' }
}

export async function disconnectIntegrationAction(type: string, id?: string) {
  const { activeCompanyId } = await requireAuth()

  if (id) {
    await db
      .update(marketplaceIntegrations)
      .set({ isActive: false, accessToken: null, refreshToken: null, clientSecret: null, apiKey: null })
      .where(
        and(
          eq(marketplaceIntegrations.companyId, activeCompanyId),
          eq(marketplaceIntegrations.id, id)
        )
      )
  } else {
    if (type === 'galaxus') {
      const [existing] = await db
        .select({ id: marketplaceIntegrations.id, metadata: marketplaceIntegrations.metadata })
        .from(marketplaceIntegrations)
        .where(
          and(
            eq(marketplaceIntegrations.companyId, activeCompanyId),
            eq(marketplaceIntegrations.type, 'galaxus')
          )
        )
        .limit(1)
      if (existing) {
        const meta = (existing.metadata as Record<string, any>) || {}
        const g = (meta.galaxus as Record<string, any>) || {}
        await db
          .update(marketplaceIntegrations)
          .set({
            isActive: false,
            clientSecret: null,
            metadata: {
              ...meta,
              galaxus: { ...g, encryptedPrivateKey: null, encryptedPassphrase: null },
            },
            updatedAt: new Date(),
          })
          .where(eq(marketplaceIntegrations.id, existing.id))
      }
    } else {
      await db
        .update(marketplaceIntegrations)
        .set({ isActive: false, accessToken: null, refreshToken: null, clientSecret: null })
        .where(
          and(
            eq(marketplaceIntegrations.companyId, activeCompanyId),
            eq(marketplaceIntegrations.type, type as any)
          )
        )
    }
  }

  revalidatePath('/integrations')
  return { success: true }
}

// ─── Galaxus (DE) ─────────────────────────────────────────────────────────────
const GalaxusIntegrationSchema = z.object({
  host: z.string().trim().min(1, { message: 'SFTP Host ist erforderlich.' }).default('ftp.digitecgalaxus.ch'),
  port: z.coerce.number().int().min(1).max(65535).default(22),
  username: z.string().trim().min(1, { message: 'SFTP Benutzername ist erforderlich.' }),
  password: z.string().optional().transform((v) => (v ? v : '')),
  sshPrivateKey: z.string().optional().transform((v) => (v ? v.trim() : '')),
  sshPassphrase: z.string().optional().transform((v) => (v ? v : '')),
  providerName: z.string().trim().min(1, { message: 'ProviderName (für Feed-Dateinamen) ist erforderlich.' }),
  supplierId: z.string().trim().min(1, { message: 'SupplierId (für EDI-Dateinamen) ist erforderlich.' }),
  environment: z.enum(['sandbox', 'production']).default('sandbox'),
  productFeedDir: z.string().trim().min(1).default('/ProductData'),
  ediInboundDir: z.string().trim().min(1),
  ediOutboundDir: z.string().trim().min(1),
  currency: z.enum(['EUR', 'CHF']).default('EUR'),
  vatRate: z.coerce.number().min(0).max(50).default(19),
  syncStockPrice: z.boolean().default(true),
  syncProductData: z.boolean().default(true),
  syncOrders: z.boolean().default(true),
  deleteProcessedEdi: z.boolean().default(true),
  autoOrderResponse: z.boolean().default(true),
  defaultLeadTimeDays: z.string().optional().transform((v) => (v && v.trim() !== '' ? Number(v) : undefined)),
  defaultRestockTimeDays: z.string().optional().transform((v) => (v && v.trim() !== '' ? Number(v) : undefined)),
  weeeNumber: z.string().optional().transform((v) => (v ? v.trim() : undefined)),
})

export async function saveGalaxusIntegrationAction(
  _state: IntegrationFormState,
  formData: FormData
): Promise<IntegrationFormState> {
  const auth = await requireAuth()

  const { ensureGalaxusTablesExist } = await import('@/db/ensure-galaxus-tables')
  await ensureGalaxusTablesExist()

  const envVal = formData.get('environment') === 'production' ? 'production' : 'sandbox'
  const { getDefaultGalaxusEdiDirs, normalizeSftpDir } = await import('@/lib/galaxus-config')
  const defaultDirs = getDefaultGalaxusEdiDirs(envVal)

  const validated = GalaxusIntegrationSchema.safeParse({
    host: formData.get('host') || 'ftp.digitecgalaxus.ch',
    port: formData.get('port') || 22,
    username: formData.get('username'),
    password: formData.get('password') || '',
    sshPrivateKey: formData.get('sshPrivateKey') || '',
    sshPassphrase: formData.get('sshPassphrase') || '',
    providerName: formData.get('providerName'),
    supplierId: formData.get('supplierId'),
    environment: envVal,
    productFeedDir: formData.get('productFeedDir') || '/ProductData',
    ediInboundDir: formData.get('ediInboundDir') || defaultDirs.ediInboundDir,
    ediOutboundDir: formData.get('ediOutboundDir') || defaultDirs.ediOutboundDir,
    currency: formData.get('currency') || 'EUR',
    vatRate: formData.get('vatRate') ?? 19,
    syncStockPrice: formData.get('syncStockPrice') === 'true' || formData.get('syncStockPrice') === 'on',
    syncProductData: formData.get('syncProductData') === 'true' || formData.get('syncProductData') === 'on',
    syncOrders: formData.get('syncOrders') === 'true' || formData.get('syncOrders') === 'on',
    deleteProcessedEdi: formData.get('deleteProcessedEdi') === 'true' || formData.get('deleteProcessedEdi') === 'on',
    autoOrderResponse: formData.get('autoOrderResponse') === 'true' || formData.get('autoOrderResponse') === 'on',
    defaultLeadTimeDays: formData.get('defaultLeadTimeDays') || '',
    defaultRestockTimeDays: formData.get('defaultRestockTimeDays') || '',
    weeeNumber: formData.get('weeeNumber') || '',
  })

  if (!validated.success) {
    return { errors: validated.error.flatten().fieldErrors }
  }

  const data = validated.data
  const { encryptSecret } = await import('@/lib/secret-crypto')
  const { clearGalaxusAuthCooldown } = await import('@/lib/galaxus-sftp')

  const [existing] = await db
    .select()
    .from(marketplaceIntegrations)
    .where(
      and(
        eq(marketplaceIntegrations.companyId, auth.activeCompanyId),
        eq(marketplaceIntegrations.type, 'galaxus')
      )
    )
    .limit(1)

  const existingMeta = (existing?.metadata as Record<string, any>) || {}
  const existingGalaxus = (existingMeta.galaxus as Record<string, any>) || {}

  const encryptedPassword = data.password
    ? encryptSecret(data.password)
    : existing?.clientSecret || null
  const encryptedPrivateKey = data.sshPrivateKey
    ? encryptSecret(data.sshPrivateKey)
    : existingGalaxus.encryptedPrivateKey || null
  const encryptedPassphrase = data.sshPassphrase
    ? encryptSecret(data.sshPassphrase)
    : existingGalaxus.encryptedPassphrase || null

  if (!encryptedPassword && !encryptedPrivateKey) {
    return {
      errors: {
        password: ['Bitte entweder ein SFTP-Passwort oder einen SSH Private Key angeben.'],
      },
    }
  }

  const galaxusMeta = {
    ...existingGalaxus,
    host: data.host,
    port: data.port,
    providerName: data.providerName,
    supplierId: data.supplierId,
    environment: data.environment,
    productFeedDir: normalizeSftpDir(data.productFeedDir, '/ProductData'),
    ediInboundDir: normalizeSftpDir(data.ediInboundDir, defaultDirs.ediInboundDir),
    ediOutboundDir: normalizeSftpDir(data.ediOutboundDir, defaultDirs.ediOutboundDir),
    currency: data.currency,
    vatRate: data.vatRate,
    syncStockPrice: data.syncStockPrice,
    syncProductData: data.syncProductData,
    syncOrders: data.syncOrders,
    deleteProcessedEdi: data.deleteProcessedEdi,
    autoOrderResponse: data.autoOrderResponse,
    defaultLeadTimeDays: data.defaultLeadTimeDays,
    defaultRestockTimeDays: data.defaultRestockTimeDays,
    weeeNumber: data.weeeNumber,
    encryptedPrivateKey,
    encryptedPassphrase,
    lastAuthErrorAt: undefined,
    lastAuthErrorMessage: undefined,
  }

  const existingProductSync = (existingMeta.productSync as Record<string, any>) || {}
  const nextMetadata = {
    ...existingMeta,
    galaxus: galaxusMeta,
    productSync: {
      enabled: data.syncStockPrice || data.syncProductData,
      syncStock: data.syncStockPrice,
      syncPrice: data.syncStockPrice,
      priceModifierType: 'none',
      priceModifierValue: 0,
      ...existingProductSync,
    },
  }

  if (existing) {
    await db
      .update(marketplaceIntegrations)
      .set({
        clientId: data.username,
        clientSecret: encryptedPassword,
        sellerId: data.supplierId,
        environment: data.environment,
        metadata: nextMetadata,
        isActive: true,
        updatedAt: new Date(),
      })
      .where(eq(marketplaceIntegrations.id, existing.id))
  } else {
    await db.insert(marketplaceIntegrations).values({
      companyId: auth.activeCompanyId,
      type: 'galaxus',
      clientId: data.username,
      clientSecret: encryptedPassword,
      sellerId: data.supplierId,
      environment: data.environment,
      metadata: nextMetadata,
    })
  }

  clearGalaxusAuthCooldown({ host: data.host, port: data.port, username: data.username })
  revalidatePath('/integrations')
  revalidatePath('/products/settings')
  return { success: true, message: 'Galaxus (DE) Einstellungen und verschlüsselte Zugangsdaten wurden gespeichert!' }
}

export async function testGalaxusConnectionAction(input: {
  host?: string
  port?: number
  username?: string
  password?: string
  sshPrivateKey?: string
  sshPassphrase?: string
  environment?: 'sandbox' | 'production'
  productFeedDir?: string
  ediInboundDir?: string
  ediOutboundDir?: string
}): Promise<{
  success: boolean
  message: string
  directories?: { path: string; label: string; exists: boolean; fileCount?: number }[]
}> {
  const auth = await requireAuth()
  const { ensureGalaxusTablesExist } = await import('@/db/ensure-galaxus-tables')
  await ensureGalaxusTablesExist()

  const [existing] = await db
    .select()
    .from(marketplaceIntegrations)
    .where(
      and(
        eq(marketplaceIntegrations.companyId, auth.activeCompanyId),
        eq(marketplaceIntegrations.type, 'galaxus')
      )
    )
    .limit(1)

  const {
    GALAXUS_DEFAULT_HOST,
    GALAXUS_DEFAULT_PORT,
    getDefaultGalaxusEdiDirs,
    normalizeSftpDir,
    resolveGalaxusConfigFromIntegration,
  } = await import('@/lib/galaxus-config')
  const { GalaxusSftpTransport } = await import('@/lib/galaxus-sftp')

  const storedConfig = existing ? resolveGalaxusConfigFromIntegration(existing) : null
  const environment = input.environment || storedConfig?.environment || 'sandbox'
  const defaultDirs = getDefaultGalaxusEdiDirs(environment)

  const transport = new GalaxusSftpTransport({
    host: (input.host || storedConfig?.host || GALAXUS_DEFAULT_HOST).trim(),
    port: Number(input.port) || storedConfig?.port || GALAXUS_DEFAULT_PORT,
    username: (input.username || storedConfig?.username || '').trim(),
    password: input.password || storedConfig?.password,
    sshPrivateKey: input.sshPrivateKey?.trim() || storedConfig?.sshPrivateKey,
    sshPassphrase: input.sshPassphrase || storedConfig?.sshPassphrase,
    providerName: storedConfig?.providerName || 'Preview',
    supplierId: storedConfig?.supplierId || '0',
    environment,
    productFeedDir: normalizeSftpDir(input.productFeedDir || storedConfig?.productFeedDir, '/ProductData'),
    ediInboundDir: normalizeSftpDir(input.ediInboundDir || storedConfig?.ediInboundDir, defaultDirs.ediInboundDir),
    ediOutboundDir: normalizeSftpDir(input.ediOutboundDir || storedConfig?.ediOutboundDir, defaultDirs.ediOutboundDir),
    currency: storedConfig?.currency || 'EUR',
    vatRate: storedConfig?.vatRate ?? 19,
    syncStockPrice: true,
    syncProductData: true,
    syncOrders: true,
    deleteProcessedEdi: true,
    autoOrderResponse: true,
  })

  return await transport.testConnection()
}

export async function previewGalaxusFeedsAction(): Promise<{
  success: boolean
  message?: string
  itemsCount?: number
  warnings?: string[]
  files?: { fileName: string; rowCount: number; preview: string; content: string }[]
}> {
  const auth = await requireAuth()
  const { ensureGalaxusTablesExist } = await import('@/db/ensure-galaxus-tables')
  await ensureGalaxusTablesExist()

  const [integration] = await db
    .select()
    .from(marketplaceIntegrations)
    .where(
      and(
        eq(marketplaceIntegrations.companyId, auth.activeCompanyId),
        eq(marketplaceIntegrations.type, 'galaxus')
      )
    )
    .limit(1)

  if (!integration) {
    return { success: false, message: 'Bitte speichere zuerst die Galaxus-Konfiguration.' }
  }

  const { generateGalaxusFeedsForIntegration } = await import('@/lib/galaxus-feeds')
  const feeds = await generateGalaxusFeedsForIntegration(auth.activeCompanyId, integration)

  const candidates = [
    feeds.stockPricingCsv,
    feeds.productDataCsv,
    feeds.mediaDataCsv,
    feeds.specificationDataCsv,
    ...(feeds.accessoryDataCsv ? [feeds.accessoryDataCsv] : []),
  ]

  return {
    success: true,
    itemsCount: feeds.itemsCount,
    warnings: feeds.warnings,
    files: candidates.map((f) => ({
      fileName: f.fileName,
      rowCount: f.rowCount,
      preview: f.content.split(/\r?\n/).slice(0, 6).join('\n'),
      content: f.content,
    })),
  }
}

export async function syncGalaxusFeedsNowAction(stage: 'stage1' | 'stage2' | 'all' = 'all'): Promise<{
  success: boolean
  message: string
  warnings?: string[]
}> {
  const auth = await requireAuth()
  const { ensureGalaxusTablesExist } = await import('@/db/ensure-galaxus-tables')
  await ensureGalaxusTablesExist()

  const [integration] = await db
    .select()
    .from(marketplaceIntegrations)
    .where(
      and(
        eq(marketplaceIntegrations.companyId, auth.activeCompanyId),
        eq(marketplaceIntegrations.type, 'galaxus'),
        eq(marketplaceIntegrations.isActive, true)
      )
    )
    .limit(1)

  if (!integration) {
    return { success: false, message: 'Keine aktive Galaxus-Integration gefunden.' }
  }

  try {
    const { GalaxusAdapter } = await import('@/adapters/marketplace/galaxus')
    const adapter = new GalaxusAdapter(integration)
    const uploaded: string[] = []
    const warnings: string[] = []

    if (stage === 'stage1' || stage === 'all') {
      const res1 = await adapter.updateListings(auth.activeCompanyId, [])
      if (res1.uploaded && res1.fileName) uploaded.push(res1.fileName)
      if (res1.warnings) warnings.push(...res1.warnings)
    }

    if (stage === 'stage2' || stage === 'all') {
      const res2 = await adapter.syncProductDataFeeds(auth.activeCompanyId)
      uploaded.push(...res2.uploadedFiles)
      warnings.push(...res2.warnings)
    }

    if (uploaded.length === 0) {
      return {
        success: false,
        message: 'Keine Feed-Dateien hochgeladen (prüfe Produkt-Mappings und Sync-Schalter).',
        warnings,
      }
    }

    revalidatePath('/integrations')
    return {
      success: true,
      message: `Galaxus Feeds erfolgreich hochgeladen: ${uploaded.join(', ')}`,
      warnings,
    }
  } catch (err: any) {
    return {
      success: false,
      message: `Galaxus Feed-Upload fehlgeschlagen: ${err?.message || String(err)}`,
    }
  }
}

export async function updateAmazonConfigAction(importFba: boolean) {
  const { activeCompanyId } = await requireAuth()
  const existing = await db.query.marketplaceIntegrations.findFirst({
    where: and(
      eq(marketplaceIntegrations.companyId, activeCompanyId),
      eq(marketplaceIntegrations.type, 'amazon')
    )
  })
  if (existing) {
    const existingMetadata = existing.metadata as any || {}
    await db.update(marketplaceIntegrations)
      .set({ metadata: { ...existingMetadata, importFba } })
      .where(eq(marketplaceIntegrations.id, existing.id))
  }
  revalidatePath('/integrations')
}

// ─── Secret Sales (Loom) ───────────────────────────────────────────────────────
const LoomIntegrationSchema = z.object({
  id: z.string().uuid().optional().nullable(),
  shopCode: z.string().trim().min(1, { message: 'Shop-Code (z.B. DE, NL, SE, TBD, VD) ist erforderlich.' }),
  shopLabel: z.string().trim().optional().transform((v) => v || ''),
  baseUrl: z.string().trim().min(1, { message: 'Loom API Base URL ist erforderlich.' }),
  apiKey: z.string().optional().transform((v) => (v ? v.trim() : '')),
  currency: z.enum(['EUR', 'SEK', 'GBP', 'PLN', 'CHF']).default('EUR'),
  syncStock: z.boolean().default(false),
  syncPrice: z.boolean().default(false),
  syncOrders: z.boolean().default(false),
  autoAcceptOrders: z.boolean().default(true),
})

export async function saveLoomIntegrationAction(
  _state: IntegrationFormState,
  formData: FormData
): Promise<IntegrationFormState> {
  const auth = await requireAuth()
  const { ensureLoomSchemaReady } = await import('@/db/ensure-loom-schema')
  await ensureLoomSchemaReady()

  const {
    normalizeLoomShopCode,
    normalizeLoomBaseUrl,
    isValidLoomBaseUrl,
    getLoomShopPreset,
    buildDefaultLoomProductSync,
  } = await import('@/lib/loom-config')
  const { encryptSecret } = await import('@/lib/secret-crypto')

  const rawId = formData.get('id')
  const validated = LoomIntegrationSchema.safeParse({
    id: typeof rawId === 'string' && rawId.trim() ? rawId.trim() : null,
    shopCode: formData.get('shopCode'),
    shopLabel: formData.get('shopLabel') || '',
    baseUrl: formData.get('baseUrl') || '',
    apiKey: formData.get('apiKey') || '',
    currency: formData.get('currency') || 'EUR',
    syncStock: formData.get('syncStock') === 'true' || formData.get('syncStock') === 'on',
    syncPrice: formData.get('syncPrice') === 'true' || formData.get('syncPrice') === 'on',
    syncOrders: formData.get('syncOrders') === 'true' || formData.get('syncOrders') === 'on',
    autoAcceptOrders: formData.get('autoAcceptOrders') !== 'false',
  })

  if (!validated.success) {
    return { errors: validated.error.flatten().fieldErrors }
  }

  const data = validated.data
  const shopCode = normalizeLoomShopCode(data.shopCode)
  if (!shopCode) {
    return { errors: { shopCode: ['Bitte einen gültigen Shop-Code angeben (z.B. DE, NL, SE, TBD, VD).'] } }
  }

  const baseUrl = normalizeLoomBaseUrl(data.baseUrl)
  if (!isValidLoomBaseUrl(baseUrl)) {
    return { errors: { baseUrl: ['Bitte eine gültige Base URL inkl. https:// angeben.'] } }
  }

  let existing: any = null
  if (data.id) {
    const [found] = await db
      .select()
      .from(marketplaceIntegrations)
      .where(
        and(
          eq(marketplaceIntegrations.companyId, auth.activeCompanyId),
          eq(marketplaceIntegrations.id, data.id),
          eq(marketplaceIntegrations.type, 'loom')
        )
      )
      .limit(1)
    existing = found || null
  } else {
    const [found] = await db
      .select()
      .from(marketplaceIntegrations)
      .where(
        and(
          eq(marketplaceIntegrations.companyId, auth.activeCompanyId),
          eq(marketplaceIntegrations.type, 'loom'),
          eq(marketplaceIntegrations.sellerId, shopCode)
        )
      )
      .limit(1)
    existing = found || null
  }

  const encryptedApiKey = data.apiKey ? encryptSecret(data.apiKey) : existing?.apiKey || null
  if (!encryptedApiKey) {
    return { errors: { apiKey: ['Loom API-Key (X-Api-Key) ist erforderlich.'] } }
  }

  const preset = getLoomShopPreset(shopCode)
  const shopLabel = data.shopLabel || preset?.label || `Loom ${shopCode}`

  const existingMeta = (existing?.metadata as Record<string, any>) || {}
  const existingLoom = (existingMeta.loom as Record<string, any>) || {}
  const existingProductSync = (existingMeta.productSync as Record<string, any>) || {}

  const defaultProductSync = buildDefaultLoomProductSync(shopCode, {
    syncStock: data.syncStock,
    syncPrice: data.syncPrice,
    currency: data.currency,
  })

  const nextProductSync = {
    ...defaultProductSync,
    ...existingProductSync,
    enabled: data.syncStock || data.syncPrice,
    syncStock: data.syncStock,
    syncPrice: data.syncPrice,
    targetCurrency: data.currency,
    enableCurrencyConversion:
      existingProductSync.enableCurrencyConversion !== undefined
        ? existingProductSync.enableCurrencyConversion
        : data.currency !== 'EUR',
  }

  const nextLoomMeta = {
    ...existingLoom,
    shopCode,
    shopLabel,
    baseUrl,
    currency: data.currency,
    syncStock: data.syncStock,
    syncPrice: data.syncPrice,
    syncOrders: data.syncOrders,
    autoAcceptOrders: data.autoAcceptOrders,
  }

  const nextMetadata = {
    ...existingMeta,
    customName: shopLabel,
    loom: nextLoomMeta,
    productSync: nextProductSync,
  }

  if (existing) {
    await db
      .update(marketplaceIntegrations)
      .set({
        sellerId: shopCode,
        apiKey: encryptedApiKey,
        environment: baseUrl,
        metadata: nextMetadata,
        isActive: true,
        updatedAt: new Date(),
      })
      .where(eq(marketplaceIntegrations.id, existing.id))
  } else {
    await db.insert(marketplaceIntegrations).values({
      companyId: auth.activeCompanyId,
      type: 'loom',
      sellerId: shopCode,
      apiKey: encryptedApiKey,
      environment: baseUrl,
      metadata: nextMetadata,
    })
  }

  revalidatePath('/integrations')
  revalidatePath('/products/settings')
  revalidatePath('/products/import')
  revalidatePath('/orders')
  return { success: true, message: `${shopLabel} wurde gespeichert!` }
}

export async function testLoomConnectionAction(input: {
  integrationId?: string
  baseUrl?: string
  apiKey?: string
}): Promise<{ success: boolean; message: string; carrierCount?: number }> {
  const auth = await requireAuth()
  const { normalizeLoomBaseUrl, isValidLoomBaseUrl, resolveLoomConfigFromIntegration } = await import('@/lib/loom-config')
  const { LoomApiClient } = await import('@/lib/loom-client')

  let storedBaseUrl = ''
  let storedApiKey = ''
  let existingMeta: Record<string, any> = {}

  if (input.integrationId) {
    const [existing] = await db
      .select()
      .from(marketplaceIntegrations)
      .where(
        and(
          eq(marketplaceIntegrations.companyId, auth.activeCompanyId),
          eq(marketplaceIntegrations.id, input.integrationId),
          eq(marketplaceIntegrations.type, 'loom')
        )
      )
      .limit(1)
    if (existing) {
      const resolved = resolveLoomConfigFromIntegration(existing)
      storedBaseUrl = resolved.baseUrl
      storedApiKey = resolved.apiKey
      existingMeta = (existing.metadata as Record<string, any>) || {}
    }
  }

  const baseUrl = normalizeLoomBaseUrl(input.baseUrl || storedBaseUrl)
  const apiKey = (input.apiKey || '').trim() || storedApiKey

  if (!isValidLoomBaseUrl(baseUrl)) {
    return { success: false, message: 'Bitte zuerst eine gültige Loom Base URL (inkl. https://) eingeben.' }
  }
  if (!apiKey) {
    return { success: false, message: 'Bitte zuerst den Loom API-Key (X-Api-Key) eingeben.' }
  }

  const client = new LoomApiClient({ baseUrl, apiKey, maxRetries: 1 })
  let ok = false
  let message = ''
  let carrierCount: number | undefined

  try {
    const res = await client.testConnection()
    ok = res.ok
    message = res.message
    carrierCount = res.carrierCount
  } catch (err: any) {
    ok = false
    message = err?.message || 'Verbindungstest zu Loom fehlgeschlagen.'
  }

  if (input.integrationId) {
    try {
      const existingLoom = (existingMeta.loom as Record<string, any>) || {}
      await db
        .update(marketplaceIntegrations)
        .set({
          metadata: {
            ...existingMeta,
            loom: {
              ...existingLoom,
              lastConnectionTestAt: Date.now(),
              lastConnectionTestOk: ok,
              lastConnectionTestMessage: message,
            },
          },
        })
        .where(
          and(
            eq(marketplaceIntegrations.companyId, auth.activeCompanyId),
            eq(marketplaceIntegrations.id, input.integrationId)
          )
        )
    } catch {
      // Non-fatal
    }
  }

  return { success: ok, message, carrierCount }
}
