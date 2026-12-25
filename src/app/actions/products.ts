'use server'

import { requireAuth } from '@/lib/session'
import { db } from '@/db/client'
import { marketplaceIntegrations } from '@/db/schema/integrations'
import { eq, and, inArray, ilike, or, ne, isNotNull, gt, sql } from 'drizzle-orm'
import { products, productMappings, unmappedMarketplaceProducts } from '@/db/schema/products'
import { revalidatePath, unstable_noStore } from 'next/cache'
import { after } from 'next/server'
import { extractSizeAndColor } from '@/lib/product-variant-parser'
import { isBWareCrossMapping } from '@/lib/galaxus-config'

export type MarketplacePriceRule = {
  id?: string
  priceModifierType: 'none' | 'percentage' | 'fixed'
  priceModifierValue: number
  priceBase?: 'standard' | 'msrp' | 'reduced' | 'all'
  minPriceThreshold?: number
  maxPriceThreshold?: number
}

export type MarketplaceSyncSettings = {
  enabled: boolean
  syncStock: boolean
  syncPrice: boolean
  allowPreorder?: boolean
  priceModifierType: 'none' | 'percentage' | 'fixed'
  priceModifierValue: number
  priceBase?: 'standard' | 'msrp' | 'reduced' | 'all'
  minPriceThreshold?: number
  maxPriceThreshold?: number
  additionalPriceRules?: MarketplacePriceRule[]
  enableCurrencyConversion?: boolean // whether foreign currency conversion is enabled
  targetCurrency?: string // 'EUR', 'SEK', 'PLN', 'CZK', etc.
  exchangeRate?: number // e.g. 11.0 for SEK
  roundingMode?: 'round' | 'decimals' // 'round' for integers (e.g. 349 kr), 'decimals' for 2 decimals
  syncIntervalHours?: number // Default is 1 if not provided
}

export async function updateMarketplaceSyncSettings(
  integrationId: string,
  settings: MarketplaceSyncSettings
) {
  const auth = await requireAuth()

  // First verify the integration belongs to the company
  const [integration] = await db
    .select()
    .from(marketplaceIntegrations)
    .where(
      and(
        eq(marketplaceIntegrations.id, integrationId),
        eq(marketplaceIntegrations.companyId, auth.activeCompanyId)
      )
    )
    .limit(1)

  if (!integration) {
    throw new Error('Integration nicht gefunden.')
  }

  // Merge the new sync settings into the existing metadata
  const existingMetadata = (integration.metadata as Record<string, any>) || {}
  const updatedMetadata: Record<string, any> = {
    ...existingMetadata,
    productSync: settings,
  }
  if (integration.type === 'loom') {
    const existingLoom = (existingMetadata.loom as Record<string, any>) || {}
    updatedMetadata.loom = {
      ...existingLoom,
      syncStock: Boolean(settings.enabled && settings.syncStock),
      syncPrice: Boolean(settings.enabled && settings.syncPrice),
      ...(settings.targetCurrency ? { currency: settings.targetCurrency } : {}),
    }
  }

  await db
    .update(marketplaceIntegrations)
    .set({ metadata: updatedMetadata })
    .where(eq(marketplaceIntegrations.id, integrationId))

  revalidatePath('/products/settings')
  return { success: true }
}

export async function triggerProductImport(integrationId: string) {
  const auth = await requireAuth()

  // Verify the integration belongs to the company
  const [integration] = await db
    .select()
    .from(marketplaceIntegrations)
    .where(
      and(
        eq(marketplaceIntegrations.id, integrationId),
        eq(marketplaceIntegrations.companyId, auth.activeCompanyId)
      )
    )
    .limit(1)

  if (!integration) {
    throw new Error('Integration nicht gefunden.')
  }

  // Clear previous sync status immediately to prevent race conditions on the client
  const metadata = (integration.metadata as any) || {}
  metadata.syncStatus = { isRunning: true, status: 'starting', message: 'Import wird im Hintergrund gestartet...', progress: 0, total: 0, lastUpdated: Date.now() }
  await db.update(marketplaceIntegrations).set({ metadata }).where(eq(marketplaceIntegrations.id, integrationId))

  // Dispatch to BullMQ worker instead of running in Next.js background
  const { getProductSyncQueue, QUEUE_PRODUCT_SYNC } = await import('@/workers/product-sync')
  
  await getProductSyncQueue().add(
    `${QUEUE_PRODUCT_SYNC}-${auth.activeCompanyId}-${integrationId}`,
    {
      companyId: auth.activeCompanyId,
      integrationId,
    },
    {
      removeOnComplete: true,
      removeOnFail: false,
    }
  )

  // To let the user see new products, we revalidate the import page
  revalidatePath('/products/import')

  return { success: true }
}

const getEanFromPayload = (payload: any) => {
  if (!payload || typeof payload !== 'object') return null;
  
  if (Array.isArray(payload.product_references)) {
    const eanRef = payload.product_references.find((r: any) => 
      r.reference_type === 'UC_EAN' || r.reference_type === 'EAN' || r.reference_type === 'UPC'
    );
    if (eanRef && eanRef.reference) return eanRef.reference;
  }
  
  if (payload.barcode) return payload.barcode;
  if (payload.variants && Array.isArray(payload.variants) && payload.variants.length > 0 && payload.variants[0].barcode) {
    return payload.variants[0].barcode;
  }

  if (payload.ean) return payload.ean;
  if (payload.EAN) return payload.EAN;
  if (payload.gtin) return payload.gtin;
  if (payload.GTIN) return payload.GTIN;

  return null;
};

const getDescriptionFromPayload = (payload: any) => {
  if (!payload || typeof payload !== 'object') return null;

  if (payload.product_description) return payload.product_description;
  if (payload.productDescription && typeof payload.productDescription === 'object') {
    if (payload.productDescription.description) return payload.productDescription.description;
    if (payload.productDescription.shortDescription) return payload.productDescription.shortDescription;
  }
  if (payload.body_html) return payload.body_html;
  if (payload.short_description) return payload.short_description;
  // Fallback to generic description, though for Mirakl this might be the offer condition
  if (payload.description && typeof payload.description === 'string') return payload.description;

  return null;
};

const getOriginPriceFromPayload = (payload: any) => {
  if (!payload || typeof payload !== 'object') return null;

  if (payload.pricing?.msrp?.amount !== undefined) {
    return String(payload.pricing.msrp.amount);
  }
  if (payload.pricing?.standardPrice?.amount !== undefined) {
    return String(payload.pricing.standardPrice.amount);
  }

  // Otto v5 standard price
  if (payload.standardPrice && payload.standardPrice.amount !== undefined) {
    return String(payload.standardPrice.amount);
  }

  if (payload.discount && payload.discount.origin_price !== undefined && payload.discount.origin_price !== null) {
    return String(payload.discount.origin_price);
  }
  
  if (payload.origin_price !== undefined && payload.origin_price !== null) {
    return String(payload.origin_price);
  }
  
  if (payload.msrp !== undefined && payload.msrp !== null) {
    return String(payload.msrp);
  }

  if (payload.prices && Array.isArray(payload.prices) && payload.prices.length > 0) {
    const priceObj = payload.prices.find((pr: any) => pr.country_code === 'DE') || payload.prices[0]
    if (priceObj && priceObj.retail_price) {
      return String(priceObj.retail_price);
    }
  }

  return null;
};

const getCategoryFromPayload = (payload: any) => {
  if (!payload || typeof payload !== 'object') return null;

  if (payload.productDescription && payload.productDescription.category) return payload.productDescription.category;
  if (payload.category_label) return payload.category_label;
  if (payload.category) return payload.category;
  if (payload.product_type) return payload.product_type;
  
  return null;
};

const getBrandFromPayload = (payload: any) => {
  if (!payload || typeof payload !== 'object') return null;

  if (payload.productDescription && payload.productDescription.brand) {
    const b = payload.productDescription.brand;
    if (typeof b === 'string') return b;
    if (typeof b === 'object' && b.name) return String(b.name);
  }

  if (payload.brand !== undefined && payload.brand !== null) {
     if (typeof payload.brand === 'string') return payload.brand;
     if (typeof payload.brand === 'number') return String(payload.brand);
     if (payload.brand.name) return String(payload.brand.name);
  }
  if (payload.vendor) return payload.vendor;
  if (payload.product_brand) return payload.product_brand;
  
  if (Array.isArray(payload.attributes)) {
     const brandAttr = payload.attributes.find((a: any) => a.name === 'Brand' || a.name === 'brand' || a.code === 'brand');
     if (brandAttr && brandAttr.value) return String(brandAttr.value);
  }
  
  return null;
};

export async function bulkCreateProductsFromUnmapped(unmappedProductIds: string[]) {
  const auth = await requireAuth()

  if (!unmappedProductIds || unmappedProductIds.length === 0) {
    throw new Error('Keine Produkte ausgewählt.')
  }

  // Fetch the selected unmapped products
  const selectedUnmapped = await db
    .select()
    .from(unmappedMarketplaceProducts)
    .where(
      and(
        eq(unmappedMarketplaceProducts.companyId, auth.activeCompanyId),
        inArray(unmappedMarketplaceProducts.id, unmappedProductIds)
      )
    )

  if (selectedUnmapped.length === 0) {
    return { success: true }
  }

  const chunkSize = 500
  const allInsertedProductIds: string[] = []
  for (let i = 0; i < selectedUnmapped.length; i += chunkSize) {
    const chunk = selectedUnmapped.slice(i, i + chunkSize)
    const chunkSkus = [...new Set(chunk.map(u => u.marketplaceSku))]

    // 1. Fetch existing products for this chunk
    const existingProducts = await db
      .select({ id: products.id, sku: products.sku, ean: products.ean })
      .from(products)
      .where(
        and(
          eq(products.companyId, auth.activeCompanyId),
          inArray(products.sku, chunkSkus)
        )
      )

    const existingSkuMap = new Map(existingProducts.map(p => [p.sku, p]))
    
    // 2. Prepare new products to insert
    const newProductsToInsert = []
    const seenSkusToInsert = new Set<string>()

    for (const unmapped of chunk) {
      if (!existingSkuMap.has(unmapped.marketplaceSku) && !seenSkusToInsert.has(unmapped.marketplaceSku)) {
        seenSkusToInsert.add(unmapped.marketplaceSku)
        
        const ean = getEanFromPayload(unmapped.rawPayload);
        const description = getDescriptionFromPayload(unmapped.rawPayload);
        const originPrice = getOriginPriceFromPayload(unmapped.rawPayload);
        const category = getCategoryFromPayload(unmapped.rawPayload);
        const brand = getBrandFromPayload(unmapped.rawPayload);
        
        let actualPrice = unmapped.price;
        const payload: any = unmapped.rawPayload;
        if (payload && typeof payload === 'object') {
          if (payload.salePrice && payload.salePrice.amount !== undefined) {
             actualPrice = String(payload.salePrice.amount);
          } else if (payload.pricing && payload.pricing.salePrice && payload.pricing.salePrice.amount !== undefined) {
             actualPrice = String(payload.pricing.salePrice.amount);
          }
        }

        let safePrice = '0'
        if (actualPrice) {
          const parsed = parseFloat(String(actualPrice).replace(',', '.'))
          if (!isNaN(parsed)) safePrice = String(parsed)
        }

        let safeStock = '0'
        if (unmapped.stock) {
           const parsed = parseInt(String(unmapped.stock), 10)
           if (!isNaN(parsed)) safeStock = String(parsed)
        }

        let safeMsrp = null
        if (originPrice) {
           const parsed = parseFloat(String(originPrice).replace(',', '.'))
           if (!isNaN(parsed)) safeMsrp = String(parsed)
        }

        const { color: extractedColor, size: extractedSize } = extractSizeAndColor(
          unmapped.marketplaceSku,
          unmapped.title,
          unmapped.rawPayload
        );

        newProductsToInsert.push({
          companyId: auth.activeCompanyId,
          sku: unmapped.marketplaceSku,
          title: unmapped.title || unmapped.marketplaceSku || 'Ohne Titel',
          description: description || null,
          price: safePrice,
          currentStock: safeStock,
          ean: ean || null,
          msrp: safeMsrp,
          category: category || null,
          brand: brand || null,
          color: extractedColor || null,
          size: extractedSize || null,
        })
      }
    }

    // 3. Bulk insert new products
    let insertedProducts: { id: string, sku: string }[] = []
    if (newProductsToInsert.length > 0) {
      insertedProducts = await db.insert(products).values(newProductsToInsert).returning({ id: products.id, sku: products.sku })
      allInsertedProductIds.push(...insertedProducts.map(p => p.id))
    }

    // Combine existing and newly inserted to get all Product IDs
    const skuToProductId = new Map<string, string>()
    for (const p of existingProducts) skuToProductId.set(p.sku, p.id)
    for (const p of insertedProducts) skuToProductId.set(p.sku, p.id)

    const skuToEan = new Map<string, string | null>()
    for (const p of existingProducts) skuToEan.set(p.sku, p.ean ? p.ean.split(',')[0].trim() : null)
    for (const p of newProductsToInsert) skuToEan.set(p.sku, p.ean || null)

    // 4. Prepare mappings to insert
    const mappingsToInsert = []
    const seenMappings = new Set<string>()

    for (const unmapped of chunk) {
      const productId = skuToProductId.get(unmapped.marketplaceSku)
      if (productId) {
        const mappingKey = `${unmapped.marketplace}-${unmapped.marketplaceSku}`
        if (!seenMappings.has(mappingKey)) {
          seenMappings.add(mappingKey)
          mappingsToInsert.push({
            companyId: auth.activeCompanyId,
            productId,
            marketplace: unmapped.marketplace,
            integrationId: unmapped.integrationId,
            marketplaceSku: unmapped.marketplaceSku,
            marketplaceProductId: unmapped.marketplaceProductId,
            syncStock: true,
            syncPrice: false,
            ean: skuToEan.get(unmapped.marketplaceSku) || null,
          })
        }
      }
    }

    // 5. Bulk insert mappings
    if (mappingsToInsert.length > 0) {
      await db.insert(productMappings).values(mappingsToInsert).onConflictDoNothing()
    }

    // 6. Delete chunk from unmapped marketplace products
    const chunkIds = chunk.map(u => u.id)
    if (chunkIds.length > 0) {
      await db.delete(unmappedMarketplaceProducts).where(
        and(
          eq(unmappedMarketplaceProducts.companyId, auth.activeCompanyId),
          inArray(unmappedMarketplaceProducts.id, chunkIds)
        )
      )
    }
  }

  revalidatePath('/products')
  revalidatePath('/products/import')
  
  return { success: true, deletedUnmapped: selectedUnmapped, createdProductIds: allInsertedProductIds }
}

export async function deleteProduct(productId: string) {
  const auth = await requireAuth()

  await db.delete(products).where(
    and(
      eq(products.id, productId),
      eq(products.companyId, auth.activeCompanyId)
    )
  )

  revalidatePath('/products')
  return { success: true }
}

export async function bulkDeleteProducts(productIds: string[]) {
  const auth = await requireAuth()

  if (!productIds || productIds.length === 0) return { success: true }

  await db.delete(products).where(
    and(
      eq(products.companyId, auth.activeCompanyId),
      inArray(products.id, productIds)
    )
  )

  revalidatePath('/products')
  return { success: true }
}

export async function blockUnmappedProducts(unmappedProductIds: string[], reason?: string) {
  const auth = await requireAuth()

  if (!unmappedProductIds || unmappedProductIds.length === 0) return { success: true, blockedUnmapped: [] }

  const blockedUnmapped = await db
    .update(unmappedMarketplaceProducts)
    .set({
      isBlocked: true,
      blockedAt: new Date(),
      blockedReason: reason || null,
      updatedAt: new Date(),
    })
    .where(
      and(
        eq(unmappedMarketplaceProducts.companyId, auth.activeCompanyId),
        inArray(unmappedMarketplaceProducts.id, unmappedProductIds)
      )
    )
    .returning()

  revalidatePath('/products/import')
  return { success: true, blockedUnmapped }
}

export async function unblockMarketplaceProducts(unmappedProductIds: string[]) {
  const auth = await requireAuth()

  if (!unmappedProductIds || unmappedProductIds.length === 0) return { success: true, unblockedUnmapped: [] }

  const unblockedUnmapped = await db
    .update(unmappedMarketplaceProducts)
    .set({
      isBlocked: false,
      blockedAt: null,
      blockedReason: null,
      updatedAt: new Date(),
    })
    .where(
      and(
        eq(unmappedMarketplaceProducts.companyId, auth.activeCompanyId),
        inArray(unmappedMarketplaceProducts.id, unmappedProductIds)
      )
    )
    .returning()

  revalidatePath('/products/import')
  return { success: true, unblockedUnmapped }
}

export async function deleteUnmappedProducts(unmappedProductIds: string[]) {
  const auth = await requireAuth()

  if (!unmappedProductIds || unmappedProductIds.length === 0) return { success: true }

  const deletedUnmapped = await db.delete(unmappedMarketplaceProducts).where(
    and(
      eq(unmappedMarketplaceProducts.companyId, auth.activeCompanyId),
      inArray(unmappedMarketplaceProducts.id, unmappedProductIds)
    )
  ).returning()

  revalidatePath('/products/import')
  return { success: true, deletedUnmapped }
}

export async function getImportSyncStatus(integrationId: string) {
  unstable_noStore()
  const auth = await requireAuth()

  const [integration] = await db
    .select()
    .from(marketplaceIntegrations)
    .where(
      and(
        eq(marketplaceIntegrations.id, integrationId),
        eq(marketplaceIntegrations.companyId, auth.activeCompanyId)
      )
    )
    .limit(1)

  if (!integration) return null

  const metadata = (integration.metadata as any) || {}
  const status = metadata.syncStatus || null

  if (status && status.isRunning && status.lastUpdated) {
    const timeSinceLastUpdate = Date.now() - status.lastUpdated;
    // If no update for 2 minutes, assume the process was killed by Vercel
    if (timeSinceLastUpdate > 120000) {
      const errorStatus = {
        isRunning: false,
        status: 'error',
        message: 'Der Import-Prozess wurde wegen Zeitüberschreitung abgebrochen (Vercel Timeout).',
        progress: status.progress,
        total: status.total,
        lastUpdated: Date.now()
      };
      
      // Update DB to clear the stuck state asynchronously
      metadata.syncStatus = errorStatus;
      db.update(marketplaceIntegrations).set({ metadata }).where(eq(marketplaceIntegrations.id, integrationId)).catch(console.error);
      
      return errorStatus;
    }
  }

  return status
}

export async function searchProducts(query: string, field: 'all' | 'sku' | 'ean' | 'title' = 'all') {
  const auth = await requireAuth()
  if (!query) return []
  
  const terms = query.trim().split(/\s+/).filter(Boolean)
  if (terms.length === 0) return []

  let validProductIds: string[] | null = null

  for (const term of terms) {
    const termMatches = await db
      .select({ id: products.id })
      .from(products)
      .leftJoin(productMappings, eq(products.id, productMappings.productId))
      .where(
        and(
          eq(products.companyId, auth.activeCompanyId),
          or(
            (field === 'all' || field === 'sku') ? ilike(products.sku, `%${term}%`) : undefined,
            (field === 'all' || field === 'title') ? ilike(products.title, `%${term}%`) : undefined,
            (field === 'all' || field === 'ean') ? ilike(products.ean, `%${term}%`) : undefined,
            (field === 'all' || field === 'sku') ? ilike(productMappings.marketplaceSku, `%${term}%`) : undefined,
            (field === 'all' || field === 'ean') ? ilike(productMappings.ean, `%${term}%`) : undefined
          )
        )
      )
    
    const ids = [...new Set(termMatches.map(m => m.id))]
    
    if (validProductIds === null) {
      validProductIds = ids
    } else {
      validProductIds = validProductIds.filter(id => ids.includes(id))
    }
    
    if (validProductIds.length === 0) break
  }

  if (!validProductIds || validProductIds.length === 0) return []

  const results = await db
    .select({
      id: products.id,
      sku: products.sku,
      title: products.title,
      price: products.price,
      currentStock: products.currentStock,
      ean: products.ean,
    })
    .from(products)
    .where(inArray(products.id, validProductIds.slice(0, 20)))

  return results
}

export async function getSuggestedProducts(sku: string, ean: string | null) {
  const auth = await requireAuth()
  if (!sku && !ean) return []
  
  const conditions = []
  if (sku) conditions.push(eq(products.sku, sku))
  if (ean) conditions.push(ilike(products.ean, `%${ean}%`))
  
  if (conditions.length === 0) return []

  const results = await db
    .select({
      id: products.id,
      sku: products.sku,
      title: products.title,
      price: products.price,
      currentStock: products.currentStock,
      ean: products.ean,
    })
    .from(products)
    .where(
      and(
        eq(products.companyId, auth.activeCompanyId),
        or(...conditions)
      )
    )
    .limit(5)
    
  return results
}

export async function mapUnmappedProductToExisting(unmappedProductId: string, productId: string) {
  const auth = await requireAuth()

  const [unmapped] = await db
    .select()
    .from(unmappedMarketplaceProducts)
    .where(
      and(
        eq(unmappedMarketplaceProducts.companyId, auth.activeCompanyId),
        eq(unmappedMarketplaceProducts.id, unmappedProductId)
      )
    )
    .limit(1)

  if (!unmapped) throw new Error('Unmapped product not found.')

  const [central] = await db
    .select()
    .from(products)
    .where(
      and(
        eq(products.companyId, auth.activeCompanyId),
        eq(products.id, productId)
      )
    )
    .limit(1)

  if (!central) throw new Error('Central product not found.')

  if (
    isBWareCrossMapping(
      { sku: central.sku, title: central.title },
      { sku: unmapped.marketplaceSku, title: unmapped.title }
    )
  ) {
    throw new Error('B-Ware darf nicht mit regulären A-Ware SKUs gemappt werden.')
  }

  const unmappedEan = getEanFromPayload(unmapped.rawPayload);

  // Create mapping
  const insertedMapping = await db.insert(productMappings).values({
    companyId: auth.activeCompanyId,
    productId: central.id,
    marketplace: unmapped.marketplace,
    integrationId: unmapped.integrationId,
    marketplaceSku: unmapped.marketplaceSku,
    marketplaceProductId: unmapped.marketplaceProductId,
    syncStock: true,
    syncPrice: false,
    ean: unmappedEan || null,
  }).onConflictDoNothing().returning({ id: productMappings.id })

  if (unmappedEan) {
    const existingEans = central.ean ? central.ean.split(',').map((s: string) => s.trim()) : [];
    if (!existingEans.includes(unmappedEan)) {
      existingEans.push(unmappedEan);
      await db.update(products).set({
        ean: existingEans.join(', '),
        updatedAt: new Date()
      }).where(eq(products.id, central.id));
    }
  }

  await db.delete(unmappedMarketplaceProducts)
    .where(eq(unmappedMarketplaceProducts.id, unmapped.id))

  // Trigger marketplace sync so the newly mapped marketplace product gets the central stock
  if (central.currentStock !== null) {
    const { pushUpdatesToMarketplaces } = await import('@/workers/product-sync')
    const runPush = async () => {
      try {
        await pushUpdatesToMarketplaces(auth.activeCompanyId, [{
          sku: central.sku,
          stock: parseInt(central.currentStock?.toString() || '0', 10)
        }])
      } catch (e) {
        console.error('[mapUnmappedProduct] Failed to push stock updates', e)
      }
    }
    try {
      after(runPush)
    } catch {
      runPush().catch(console.error)
    }
  }

  revalidatePath('/products')
  revalidatePath('/products/import')
  
  return { success: true, deletedUnmapped: [unmapped], createdMappingIds: insertedMapping.map(m => m.id) }
}

export async function addManualMapping(productId: string, integrationId: string, sku: string, ean: string) {
  const auth = await requireAuth()
  
  const [integration] = await db.select().from(marketplaceIntegrations).where(
    and(
      eq(marketplaceIntegrations.id, integrationId),
      eq(marketplaceIntegrations.companyId, auth.activeCompanyId)
    )
  ).limit(1)

  if (!integration) throw new Error('Integration nicht gefunden.')

  const [centralProduct] = await db
    .select({ id: products.id, sku: products.sku, title: products.title, ean: products.ean })
    .from(products)
    .where(and(eq(products.id, productId), eq(products.companyId, auth.activeCompanyId)))
    .limit(1)

  if (!centralProduct) throw new Error('Produkt nicht gefunden.')

  if (
    isBWareCrossMapping(
      { sku: centralProduct.sku, title: centralProduct.title },
      { sku, title: centralProduct.title }
    )
  ) {
    throw new Error('B-Ware bleibt auf eigenen SKUs und darf nicht auf reguläre SKUs gemappt werden.')
  }

  let finalEan = ean || null
  if (!finalEan && centralProduct.ean) {
    finalEan = centralProduct.ean.split(',')[0].trim()
  }

  await db.insert(productMappings).values({
    companyId: auth.activeCompanyId,
    productId,
    marketplace: integration.type as any,
    integrationId: integration.id,
    marketplaceSku: sku,
    ean: finalEan,
    syncStock: true,
    syncPrice: false,
  }).onConflictDoNothing()
}

export async function deleteMapping(mappingId: string) {
  const auth = await requireAuth()
  
  const [mappingToDelete] = await db.select().from(productMappings).where(
    and(
      eq(productMappings.id, mappingId),
      eq(productMappings.companyId, auth.activeCompanyId)
    )
  )

  if (!mappingToDelete) return;

  // Re-create it in unmappedMarketplaceProducts so it shows up in the import list again
  await db.insert(unmappedMarketplaceProducts).values({
    companyId: auth.activeCompanyId,
    marketplace: mappingToDelete.marketplace,
    integrationId: mappingToDelete.integrationId,
    marketplaceSku: mappingToDelete.marketplaceSku,
    marketplaceProductId: mappingToDelete.marketplaceProductId,
    title: mappingToDelete.marketplaceSku, // Fallback title
    updatedAt: new Date()
  }).onConflictDoUpdate({
    target: [unmappedMarketplaceProducts.companyId, unmappedMarketplaceProducts.integrationId, unmappedMarketplaceProducts.marketplaceSku],
    set: {
      updatedAt: new Date()
    }
  })

  // Delete the mapping
  await db.delete(productMappings).where(eq(productMappings.id, mappingId))
}

export async function updateProductStockInline(productId: string, newStock: number) {
  const auth = await requireAuth()

  const safeStock = Math.max(0, newStock)

  // Verify and get the product
  const [product] = await db.select()
    .from(products)
    .where(and(eq(products.id, productId), eq(products.companyId, auth.activeCompanyId)))

  if (!product) throw new Error("Product not found")

  // Update central stock
  await db.update(products)
    .set({ currentStock: safeStock.toString(), updatedAt: new Date() })
    .where(eq(products.id, productId))

  // Trigger sync in the background so the UI doesn't hang
  const { pushUpdatesToMarketplaces } = await import('@/workers/product-sync')
  const runPush = async () => {
    try {
      await pushUpdatesToMarketplaces(auth.activeCompanyId, [{
        sku: product.sku,
        stock: safeStock
      }])
    } catch (error) {
      console.error('[updateProductStockInline] Background sync failed:', error)
    }
  }
  try {
    after(runPush)
  } catch {
    runPush().catch(console.error)
  }

  revalidatePath('/products')

  return { success: true }
}

export async function updateProductPriceInline(productId: string, newPrice: number) {
  const auth = await requireAuth()

  // Verify and get the product
  const [product] = await db.select()
    .from(products)
    .where(and(eq(products.id, productId), eq(products.companyId, auth.activeCompanyId)))

  if (!product) throw new Error("Product not found")

  // Update central price
  await db.update(products)
    .set({ price: newPrice.toString(), updatedAt: new Date() })
    .where(eq(products.id, productId))

  // Trigger sync in the background so the UI doesn't hang
  const { pushUpdatesToMarketplaces } = await import('@/workers/product-sync')
  const runPush = async () => {
    try {
      await pushUpdatesToMarketplaces(auth.activeCompanyId, [{
        sku: product.sku,
        price: newPrice
      }])
    } catch (error) {
      console.error('[updateProductPriceInline] Background sync failed:', error)
    }
  }
  try {
    after(runPush)
  } catch {
    runPush().catch(console.error)
  }

  revalidatePath('/products')
  revalidatePath('/products/inventory')

  return { success: true }
}

export async function updateProductPurchasePriceInline(productId: string, newPurchasePrice: number | null) {
  const auth = await requireAuth()

  const [product] = await db
    .select({ id: products.id })
    .from(products)
    .where(and(eq(products.id, productId), eq(products.companyId, auth.activeCompanyId)))

  if (!product) throw new Error('Produkt nicht gefunden.')

  const formattedPrice =
    newPurchasePrice === null || newPurchasePrice === undefined || isNaN(newPurchasePrice)
      ? null
      : Math.max(0, newPurchasePrice).toFixed(2)

  await db
    .update(products)
    .set({ purchasePrice: formattedPrice, updatedAt: new Date() })
    .where(eq(products.id, productId))

  revalidatePath('/products')
  revalidatePath('/products/inventory')
  revalidatePath(`/products/${productId}`)

  return { success: true, purchasePrice: formattedPrice }
}

export async function updateProductVariantInfoInline(
  productId: string,
  data: { color?: string | null; size?: string | null }
) {
  const auth = await requireAuth()

  const [product] = await db
    .select()
    .from(products)
    .where(and(eq(products.id, productId), eq(products.companyId, auth.activeCompanyId)))

  if (!product) throw new Error('Product not found')

  const updateData: { color?: string | null; size?: string | null; updatedAt: Date } = {
    updatedAt: new Date(),
  }
  if (data.color !== undefined) {
    updateData.color = data.color ? data.color.trim() : null
  }
  if (data.size !== undefined) {
    updateData.size = data.size ? data.size.trim() : null
  }

  await db
    .update(products)
    .set(updateData)
    .where(eq(products.id, productId))

  const { revalidatePath } = await import('next/cache')
  revalidatePath('/products')
  revalidatePath(`/products/${productId}`)

  return { success: true }
}

export async function triggerGlobalMarketplaceSync() {
  const auth = await requireAuth()

  // Fetch all products
  const allProducts = await db
    .select({
      sku: products.sku,
      currentStock: products.currentStock,
      price: products.price,
      msrp: products.msrp,
      reducedPrice: products.reducedPrice,
      saleStartDate: products.saleStartDate,
      saleEndDate: products.saleEndDate
    })
    .from(products)
    .where(eq(products.companyId, auth.activeCompanyId))

  if (allProducts.length === 0) return { totalUpdatesSent: 0, activeMarketplaces: [], failedMarketplaces: [] }

  // Prepare updates payload
  const updates = allProducts.map(p => ({
    sku: p.sku,
    stock: p.currentStock !== null && p.currentStock !== undefined ? Number(p.currentStock) : undefined,
    price: p.price !== null && p.price !== undefined ? Number(p.price) : undefined,
    msrp: p.msrp !== null && p.msrp !== undefined ? Number(p.msrp) : undefined,
    reducedPrice: p.reducedPrice !== null && p.reducedPrice !== undefined ? Number(p.reducedPrice) : undefined,
    saleStartDate: p.saleStartDate ? p.saleStartDate : undefined,
    saleEndDate: p.saleEndDate ? p.saleEndDate : undefined
  }))

  const { pushUpdatesToMarketplaces } = await import('@/workers/product-sync')

  // Push all updates. pushUpdatesToMarketplaces groups them by integration
  return await pushUpdatesToMarketplaces(auth.activeCompanyId, updates)
}

export async function triggerMarketplaceSyncForProducts(productIds: string[]) {
  const auth = await requireAuth()
  
  if (!productIds || productIds.length === 0) return { totalUpdatesSent: 0, activeMarketplaces: [], failedMarketplaces: [] }

  const { inArray, and } = await import('drizzle-orm')

  const selectedProducts = await db
    .select({
      sku: products.sku,
      currentStock: products.currentStock,
      price: products.price,
      msrp: products.msrp,
      reducedPrice: products.reducedPrice,
      saleStartDate: products.saleStartDate,
      saleEndDate: products.saleEndDate
    })
    .from(products)
    .where(
      and(
        eq(products.companyId, auth.activeCompanyId),
        inArray(products.id, productIds)
      )
    )

  if (selectedProducts.length === 0) return { totalUpdatesSent: 0, activeMarketplaces: [], failedMarketplaces: [] }

  // Prepare updates payload
  const updates = selectedProducts.map(p => ({
    sku: p.sku,
    stock: p.currentStock !== null && p.currentStock !== undefined ? Number(p.currentStock) : undefined,
    price: p.price !== null && p.price !== undefined ? Number(p.price) : undefined,
    msrp: p.msrp !== null && p.msrp !== undefined ? Number(p.msrp) : undefined,
    reducedPrice: p.reducedPrice !== null && p.reducedPrice !== undefined ? Number(p.reducedPrice) : undefined,
    saleStartDate: p.saleStartDate ? p.saleStartDate : undefined,
    saleEndDate: p.saleEndDate ? p.saleEndDate : undefined
  }))

  const { pushUpdatesToMarketplaces } = await import('@/workers/product-sync')

  // Push all updates. pushUpdatesToMarketplaces groups them by integration
  return await pushUpdatesToMarketplaces(auth.activeCompanyId, updates)
}

export async function getAutoMappableProducts() {
  const auth = await requireAuth()

  const unmapped = await db
    .select()
    .from(unmappedMarketplaceProducts)
    .where(
      and(
        eq(unmappedMarketplaceProducts.companyId, auth.activeCompanyId),
        eq(unmappedMarketplaceProducts.isBlocked, false)
      )
    )

  if (unmapped.length === 0) return []

  const unmappedWithKeys = unmapped.map(p => ({
    ...p,
    ean: getEanFromPayload(p.rawPayload)
  }))

  const eans = [...new Set(unmappedWithKeys.filter(p => !!p.ean).map(p => p.ean as string))]
  const skus = [...new Set(unmappedWithKeys.map(p => p.marketplaceSku))]

  const conditions = []
  if (eans.length > 0) conditions.push(or(...eans.map(e => ilike(products.ean, `%${e}%`))))
  if (skus.length > 0) conditions.push(inArray(products.sku, skus))
  if (conditions.length === 0) return []

  const existing = await db
    .select({
      id: products.id,
      sku: products.sku,
      title: products.title,
      ean: products.ean,
    })
    .from(products)
    .where(
      and(
        eq(products.companyId, auth.activeCompanyId),
        or(...conditions)
      )
    )

  const eanMap = new Map()
  const skuMap = new Map()
  for (const prod of existing) {
    if (prod.ean) {
      const prodEans = prod.ean.split(',').map((s: string) => s.trim())
      for (const e of prodEans) {
        if (!eanMap.has(e)) eanMap.set(e, prod)
      }
    }
    if (prod.sku && !skuMap.has(prod.sku)) skuMap.set(prod.sku, prod)
  }

  const matches = []
  for (const u of unmappedWithKeys) {
    const skuMatch = skuMap.get(u.marketplaceSku)
    const eanMatch = u.ean ? eanMap.get(u.ean) : null

    const match = skuMatch || eanMatch
    if (match) {
      if (
        isBWareCrossMapping(
          { sku: match.sku, title: match.title },
          { sku: u.marketplaceSku, title: u.title }
        )
      ) {
        continue
      }
      const isSkuMatch = skuMatch && skuMatch.id === match.id
      const isEanMatch = eanMatch && eanMatch.id === match.id
      let matchReason = isSkuMatch ? 'SKU' : 'EAN'
      if (isSkuMatch && isEanMatch) {
        matchReason = 'SKU & EAN'
      }

      matches.push({
        unmappedId: u.id,
        unmappedSku: u.marketplaceSku,
        unmappedTitle: u.title,
        unmappedMarketplace: u.marketplace,
        ean: u.ean,
        matchedProductId: match.id,
        matchedProductSku: match.sku,
        matchedProductTitle: match.title,
        matchReason
      })
    }
  }

  return matches
}

export async function bulkAutoMapProducts(mappings: { unmappedId: string, matchedProductId: string }[]) {
  const auth = await requireAuth()

  if (!mappings || mappings.length === 0) return { success: true, deletedUnmapped: [], createdMappingIds: [] }

  const unmappedIds = mappings.map(m => m.unmappedId)
  const centralProductIds = [...new Set(mappings.map(m => m.matchedProductId))]

  // Fetch unmapped products
  const unmappedProducts = await db
    .select()
    .from(unmappedMarketplaceProducts)
    .where(
      and(
        eq(unmappedMarketplaceProducts.companyId, auth.activeCompanyId),
        inArray(unmappedMarketplaceProducts.id, unmappedIds)
      )
    )

  if (unmappedProducts.length === 0) return { success: true, deletedUnmapped: [], createdMappingIds: [] }

  // Fetch central products
  const centralProducts = await db
    .select()
    .from(products)
    .where(
      and(
        eq(products.companyId, auth.activeCompanyId),
        inArray(products.id, centralProductIds)
      )
    )
    
  const centralProductsMap = new Map(centralProducts.map(p => [p.id, p]))
  const unmappedProductsMap = new Map(unmappedProducts.map(u => [u.id, u]))

  const mappingsToInsert = []
  const stockUpdates: {sku: string, stock: number}[] = []
  
  // We need to keep track of EAN updates for central products
  // productId -> Set of new EANs
  const productEanUpdates = new Map<string, Set<string>>()
  
  const allDeletedUnmapped: any[] = []

  for (const mapping of mappings) {
    const unmapped = unmappedProductsMap.get(mapping.unmappedId)
    const central = centralProductsMap.get(mapping.matchedProductId)
    
    if (unmapped && central) {
      if (
        isBWareCrossMapping(
          { sku: central.sku, title: central.title },
          { sku: unmapped.marketplaceSku, title: unmapped.title }
        )
      ) {
        continue
      }
      const unmappedEan = getEanFromPayload(unmapped.rawPayload);
      
      mappingsToInsert.push({
        companyId: auth.activeCompanyId,
        productId: central.id,
        marketplace: unmapped.marketplace,
        integrationId: unmapped.integrationId,
        marketplaceSku: unmapped.marketplaceSku,
        marketplaceProductId: unmapped.marketplaceProductId,
        syncStock: true,
        syncPrice: false,
        ean: unmappedEan || null,
      })
      
      if (unmappedEan) {
        const existingEans = central.ean ? central.ean.split(',').map((s: string) => s.trim()) : [];
        if (!existingEans.includes(unmappedEan)) {
          if (!productEanUpdates.has(central.id)) {
            productEanUpdates.set(central.id, new Set(existingEans))
          }
          productEanUpdates.get(central.id)!.add(unmappedEan)
        }
      }
      
      if (central.currentStock !== null) {
        stockUpdates.push({
          sku: central.sku,
          stock: parseInt(central.currentStock?.toString() || '0', 10)
        })
      }
      
      allDeletedUnmapped.push(unmapped)
    }
  }

  const allCreatedMappingIds: string[] = []
  
  if (mappingsToInsert.length > 0) {
    const insertedMappings = await db.insert(productMappings).values(mappingsToInsert).onConflictDoNothing().returning({ id: productMappings.id })
    allCreatedMappingIds.push(...insertedMappings.map(m => m.id))
  }
  
  // Update EANs
  for (const [productId, eanSet] of productEanUpdates.entries()) {
    await db.update(products).set({
      ean: Array.from(eanSet).join(', '),
      updatedAt: new Date()
    }).where(eq(products.id, productId))
  }
  
  // Delete unmapped
  const idsToDelete = allDeletedUnmapped.map(u => u.id)
  if (idsToDelete.length > 0) {
    await db.delete(unmappedMarketplaceProducts).where(
      and(
        eq(unmappedMarketplaceProducts.companyId, auth.activeCompanyId),
        inArray(unmappedMarketplaceProducts.id, idsToDelete)
      )
    )
  }

  // Trigger sync
  if (stockUpdates.length > 0) {
    const { pushUpdatesToMarketplaces } = await import('@/workers/product-sync')
    const runPush = async () => {
      try {
        await pushUpdatesToMarketplaces(auth.activeCompanyId, stockUpdates)
      } catch (e) {
        console.error('[bulkAutoMapProducts] Failed to push stock updates', e)
      }
    }
    try {
      after(runPush)
    } catch {
      runPush().catch(console.error)
    }
  }
  
  revalidatePath('/products')
  revalidatePath('/products/import')

  return { success: true, deletedUnmapped: allDeletedUnmapped, createdMappingIds: allCreatedMappingIds }
}

export async function undoUnmappedAction(payload: {
  type: 'delete' | 'map' | 'create' | 'block' | 'unblock';
  restoredUnmapped: any[];
  createdProductIds?: string[];
  createdMappingIds?: string[];
}) {
  const auth = await requireAuth()
  if (!payload || !payload.restoredUnmapped || payload.restoredUnmapped.length === 0) {
    return { success: true }
  }

  if (payload.type === 'block') {
    // Unblock the products
    const ids = payload.restoredUnmapped.map((p: any) => p.id)
    await db
      .update(unmappedMarketplaceProducts)
      .set({ isBlocked: false, blockedAt: null, updatedAt: new Date() })
      .where(
        and(
          eq(unmappedMarketplaceProducts.companyId, auth.activeCompanyId),
          inArray(unmappedMarketplaceProducts.id, ids)
        )
      )
  } else if (payload.type === 'unblock') {
    // Re-block the products
    const ids = payload.restoredUnmapped.map((p: any) => p.id)
    await db
      .update(unmappedMarketplaceProducts)
      .set({ isBlocked: true, blockedAt: new Date(), updatedAt: new Date() })
      .where(
        and(
          eq(unmappedMarketplaceProducts.companyId, auth.activeCompanyId),
          inArray(unmappedMarketplaceProducts.id, ids)
        )
      )
  } else {
    // 1. Restore the unmapped products
    const valuesToInsert = payload.restoredUnmapped.map((p: any) => ({
      ...p,
      createdAt: new Date(p.createdAt),
      updatedAt: new Date(),
    }))
    await db.insert(unmappedMarketplaceProducts).values(valuesToInsert).onConflictDoNothing()
  }

  // 2. Revert side-effects
  if (payload.type === 'map' && payload.createdMappingIds && payload.createdMappingIds.length > 0) {
    await db.delete(productMappings).where(
      and(
        eq(productMappings.companyId, auth.activeCompanyId),
        inArray(productMappings.id, payload.createdMappingIds)
      )
    )
  }

  if (payload.type === 'create' && payload.createdProductIds && payload.createdProductIds.length > 0) {
    await db.delete(products).where(
      and(
        eq(products.companyId, auth.activeCompanyId),
        inArray(products.id, payload.createdProductIds)
      )
    )
  }

  revalidatePath('/products/import')
  revalidatePath('/products')
  return { success: true }
}

export async function toggleProductSync(productId: string, field: 'stock' | 'price', value: boolean) {
  const auth = await requireAuth()

  if (field === 'stock') {
    await db.update(productMappings)
      .set({ syncStock: value })
      .where(
        and(
          eq(productMappings.productId, productId),
          eq(productMappings.companyId, auth.activeCompanyId)
        )
      )
  } else {
    await db.update(productMappings)
      .set({ syncPrice: value })
      .where(
        and(
          eq(productMappings.productId, productId),
          eq(productMappings.companyId, auth.activeCompanyId)
        )
      )
  }

  revalidatePath('/products')
  return { success: true }
}

export async function bulkToggleProductSync(productIds: string[], field: 'stock' | 'price', value: boolean) {
  const auth = await requireAuth()

  if (!productIds || productIds.length === 0) return { success: true }

  if (field === 'stock') {
    await db.update(productMappings)
      .set({ syncStock: value })
      .where(
        and(
          inArray(productMappings.productId, productIds),
          eq(productMappings.companyId, auth.activeCompanyId)
        )
      )
  } else {
    await db.update(productMappings)
      .set({ syncPrice: value })
      .where(
        and(
          inArray(productMappings.productId, productIds),
          eq(productMappings.companyId, auth.activeCompanyId)
        )
      )
  }

  revalidatePath('/products')
  return { success: true }
}

export async function bulkUpdateCustomsData(productIds: string[], hsCode: string, countryOfOrigin: string) {
  const auth = await requireAuth()

  if (!productIds || productIds.length === 0) return { success: true }

  await db.update(products)
    .set({
      hsCode: hsCode || null,
      countryOfOrigin: countryOfOrigin || 'DE',
      updatedAt: new Date()
    })
    .where(
      and(
        inArray(products.id, productIds),
        eq(products.companyId, auth.activeCompanyId)
      )
    )

  revalidatePath('/products')
  return { success: true }
}


export async function bulkUpdateStockAndPrice(
  productIds: string[], 
  newStock?: number, 
  newPrice?: number, 
  newReducedPrice?: number, 
  newMsrp?: number, 
  newSaleStartDate?: Date | null, 
  newSaleEndDate?: Date | null,
  newTaxRate?: string | number,
  newPurchasePrice?: number | null
) {
  const auth = await requireAuth()
  if (productIds.length === 0) return { success: true }

  const updates: Partial<{ currentStock: string; price: string; reducedPrice: string | null; msrp: string | null; purchasePrice: string | null; saleStartDate: Date | null; saleEndDate: Date | null; taxRate: string; updatedAt: Date }> = { updatedAt: new Date() }
  let safeStock: number | undefined
  let safePrice: number | undefined
  let safeReducedPrice: number | undefined
  let safeMsrp: number | undefined

  if (newTaxRate !== undefined && newTaxRate !== '') {
    const parsed = typeof newTaxRate === 'number' ? newTaxRate : parseFloat(newTaxRate.toString().replace('%', '').replace(',', '.'))
    if (!isNaN(parsed)) {
      const rate = parsed > 1 ? parsed / 100 : parsed
      updates.taxRate = rate.toFixed(4)
    }
  }

  if (newPurchasePrice !== undefined) {
    if (newPurchasePrice === null || isNaN(newPurchasePrice)) {
      updates.purchasePrice = null
    } else {
      updates.purchasePrice = Math.max(0, newPurchasePrice).toFixed(2)
    }
  }

  if (newStock !== undefined) {
    safeStock = Math.max(0, newStock)
    updates.currentStock = safeStock.toString()
  }
  
  if (newMsrp !== undefined) {
    if (newMsrp === 0 || newMsrp === null) {
      updates.msrp = null
      safeMsrp = 0
    } else {
      safeMsrp = Math.max(0, newMsrp)
      updates.msrp = safeMsrp.toString()
    }
  }
if (newSaleStartDate !== undefined) {
    updates.saleStartDate = newSaleStartDate
  }
  if (newSaleEndDate !== undefined) {
    updates.saleEndDate = newSaleEndDate
  }
  if (newPrice !== undefined) {
    safePrice = Math.max(0, newPrice)
    updates.price = safePrice.toString()
  }
  
  if (newReducedPrice !== undefined) {
    if (newReducedPrice === 0 || newReducedPrice === null) {
      updates.reducedPrice = null
      safeReducedPrice = 0
    } else {
      safeReducedPrice = Math.max(0, newReducedPrice)
      updates.reducedPrice = safeReducedPrice.toString()
    }
  }

  if (Object.keys(updates).length === 1) {
    // Only updatedAt was set, nothing to do
    return { success: true }
  }

  // Get products to find their SKUs for syncing
  const { inArray } = await import('drizzle-orm')
  const selectedProducts = await db.select({ sku: products.sku, id: products.id })
    .from(products)
    .where(and(inArray(products.id, productIds), eq(products.companyId, auth.activeCompanyId)))

  if (selectedProducts.length === 0) return { success: true }

  // Update DB
  await db.update(products)
    .set(updates)
    .where(and(inArray(products.id, productIds), eq(products.companyId, auth.activeCompanyId)))

  // Trigger Sync only if marketplace-relevant fields changed
  const hasMarketplaceChanges =
    safeStock !== undefined ||
    safePrice !== undefined ||
    safeReducedPrice !== undefined ||
    safeMsrp !== undefined ||
    newSaleStartDate !== undefined ||
    newSaleEndDate !== undefined

  if (hasMarketplaceChanges) {
    const { pushUpdatesToMarketplaces } = await import('@/workers/product-sync')
    const runPush = async () => {
      try {
        const syncPayload = selectedProducts.map(p => ({
          sku: p.sku,
          stock: safeStock,
          price: safePrice,
          reducedPrice: safeReducedPrice,
          msrp: safeMsrp,
          saleStartDate: newSaleStartDate,
          saleEndDate: newSaleEndDate
        }))
        await pushUpdatesToMarketplaces(auth.activeCompanyId, syncPayload)
      } catch (error) {
        console.error('[bulkUpdateStockAndPrice] Background sync failed:', error)
      }
    }
    try {
      after(runPush)
    } catch {
      runPush().catch(console.error)
    }
  }

  revalidatePath('/products')
  revalidatePath('/products/inventory')

  return { success: true }
}

export async function mergeProductsAction(masterId: string, sourceId: string) {
  const auth = await requireAuth()
  const companyId = auth.activeCompanyId
  if (!companyId) throw new Error("Unauthorized")

  try {
    let finalMasterStock = 0
    let masterSku = ''

    await db.transaction(async (tx) => {
      // 1. Fetch products
      const [master, source] = await Promise.all([
        tx.select().from(products).where(and(eq(products.id, masterId), eq(products.companyId, companyId))).limit(1).then(res => res[0]),
        tx.select().from(products).where(and(eq(products.id, sourceId), eq(products.companyId, companyId))).limit(1).then(res => res[0])
      ])

      if (!master || !source) throw new Error("Produkte nicht gefunden")

      masterSku = master.sku

      // 2. Re-assign mappings
      await tx.update(productMappings)
        .set({ productId: master.id })
        .where(and(eq(productMappings.productId, source.id), eq(productMappings.companyId, companyId)))

      // 3. Re-assign any variant children pointing to source
      await tx.update(products)
        .set({ parentId: master.id })
        .where(and(eq(products.parentId, source.id), eq(products.companyId, companyId)))

      // 4. Update stock (sum them) and inherit missing attributes into master
      const newStock = Number(master.currentStock || 0) + Number(source.currentStock || 0)
      finalMasterStock = newStock

      const masterUpdates: Record<string, any> = {
        currentStock: newStock.toString(),
        updatedAt: new Date(),
      }

      if (!master.color && source.color) masterUpdates.color = source.color
      if (!master.size && source.size) masterUpdates.size = source.size
      if (!master.ean && source.ean) masterUpdates.ean = source.ean
      if (!master.hsCode && source.hsCode) masterUpdates.hsCode = source.hsCode
      if (!master.countryOfOrigin && source.countryOfOrigin) masterUpdates.countryOfOrigin = source.countryOfOrigin
      if (!master.weight && source.weight) masterUpdates.weight = source.weight
      if (!master.storageLocation && source.storageLocation) masterUpdates.storageLocation = source.storageLocation
      if (!master.description && source.description) masterUpdates.description = source.description
      if (!master.brand && source.brand) masterUpdates.brand = source.brand
      if (!master.category && source.category) masterUpdates.category = source.category
      if (!master.price && source.price) masterUpdates.price = source.price
      if (!master.purchasePrice && source.purchasePrice) masterUpdates.purchasePrice = source.purchasePrice
      if (!master.msrp && source.msrp) masterUpdates.msrp = source.msrp
      if (!master.reducedPrice && source.reducedPrice) {
        masterUpdates.reducedPrice = source.reducedPrice
        masterUpdates.saleStartDate = source.saleStartDate
        masterUpdates.saleEndDate = source.saleEndDate
      }

      await tx.update(products)
        .set(masterUpdates)
        .where(and(eq(products.id, master.id), eq(products.companyId, companyId)))

      // 5. Delete source product
      await tx.delete(products)
        .where(and(eq(products.id, source.id), eq(products.companyId, companyId)))
    })

    // Background sync to marketplaces if stock was updated
    if (masterSku) {
      const { pushUpdatesToMarketplaces } = await import('@/workers/product-sync')
      const runPush = async () => {
        try {
          await pushUpdatesToMarketplaces(companyId, [{
            sku: masterSku,
            stock: finalMasterStock,
          }])
        } catch (syncErr) {
          console.error('[mergeProductsAction] Background sync failed:', syncErr)
        }
      }
      try {
        after(runPush)
      } catch {
        runPush().catch(console.error)
      }
    }
    
    revalidatePath('/products')
    return { success: true }
  } catch (err: any) {
    console.error("Merge error:", err)
    return { success: false, error: err.message || "Unbekannter Fehler beim Zusammenfassen" }
  }
}

export async function setProductMainSku(productId: string, newSku: string) {
  const auth = await requireAuth()
  const companyId = auth.activeCompanyId
  if (!companyId) throw new Error("Nicht autorisiert")

  const cleanSku = newSku.trim()
  if (!cleanSku) throw new Error("Ungültige SKU angegeben.")

  try {
    // 1. Check current product
    const [product] = await db
      .select({ id: products.id, sku: products.sku, title: products.title })
      .from(products)
      .where(and(eq(products.id, productId), eq(products.companyId, companyId)))
      .limit(1)

    if (!product) throw new Error("Produkt nicht gefunden.")
    if (product.sku === cleanSku) {
      return { success: true }
    }

    // 2. Check if another product already uses this SKU
    const [existingWithSku] = await db
      .select({ id: products.id, title: products.title })
      .from(products)
      .where(and(
        eq(products.companyId, companyId),
        eq(products.sku, cleanSku),
        ne(products.id, productId)
      ))
      .limit(1)

    if (existingWithSku) {
      return {
        success: false,
        error: `Die SKU "${cleanSku}" wird bereits von einem anderen Produkt ("${existingWithSku.title || 'Ohne Titel'}") verwendet. Bitte fassen Sie die Produkte zusammen oder wählen Sie eine andere SKU.`
      }
    }

    // 3. Update the main SKU
    await db
      .update(products)
      .set({
        sku: cleanSku,
        updatedAt: new Date()
      })
      .where(and(eq(products.id, productId), eq(products.companyId, companyId)))

    revalidatePath(`/products/${productId}`)
    revalidatePath('/products')

    return { success: true }
  } catch (err: any) {
    console.error("setProductMainSku error:", err)
    return { success: false, error: err.message || "Fehler beim Aktualisieren der Haupt-SKU" }
  }
}

export async function restoreMarketplaceOfferPrices(integrationId: string) {
  const auth = await requireAuth()

  const [integration] = await db
    .select()
    .from(marketplaceIntegrations)
    .where(
      and(
        eq(marketplaceIntegrations.id, integrationId),
        eq(marketplaceIntegrations.companyId, auth.activeCompanyId)
      )
    )
    .limit(1)

  if (!integration) {
    throw new Error('Integration nicht gefunden.')
  }

  const { getAdapterForIntegration } = await import('@/workers/marketplace-sync')
  const adapter = getAdapterForIntegration(integration)
  if (!adapter || !adapter.updateListings) {
    throw new Error('Adapter unterstützt keine Angebotsaktualisierungen.')
  }

  const mappedItems = await db
    .select({
      marketplaceSku: productMappings.marketplaceSku,
      marketplaceProductId: productMappings.marketplaceProductId,
      price: products.price,
      msrp: products.msrp,
      reducedPrice: products.reducedPrice,
      saleStartDate: products.saleStartDate,
      saleEndDate: products.saleEndDate,
      stock: products.currentStock
    })
    .from(productMappings)
    .innerJoin(products, eq(productMappings.productId, products.id))
    .where(
      and(
        eq(productMappings.integrationId, integrationId),
        eq(productMappings.companyId, auth.activeCompanyId),
        isNotNull(products.reducedPrice),
        gt(products.reducedPrice, '0')
      )
    )

  if (mappedItems.length === 0) {
    return { success: true, count: 0, message: 'Keine Produkte mit reduziertem Preis gefunden.' }
  }

  const meta = (integration.metadata as any) || {}
  const syncSettings = meta.productSync || {}
  const isConversionEnabled = syncSettings.enableCurrencyConversion !== undefined
    ? syncSettings.enableCurrencyConversion
    : (syncSettings.targetCurrency ? syncSettings.targetCurrency !== 'EUR' : (meta.customName?.toLowerCase().includes('se') || meta.shopId === '4362'))

  const targetCurrency = isConversionEnabled
    ? (syncSettings.targetCurrency || ((meta.customName?.toLowerCase().includes('se') || meta.shopId === '4362') ? 'SEK' : 'EUR'))
    : 'EUR'
  const isSek = targetCurrency === 'SEK'
  const exchangeRate = isConversionEnabled && syncSettings.exchangeRate !== undefined && syncSettings.exchangeRate > 0
    ? parseFloat(syncSettings.exchangeRate.toString())
    : (isConversionEnabled && isSek ? 11.0 : 1.0)
  const roundingMode: 'round' | 'decimals' = syncSettings.roundingMode || (isSek ? 'round' : 'decimals')

  const convertCurrency = (val: number): number => {
    if (!isConversionEnabled || !exchangeRate || exchangeRate === 1.0) return Math.round(val * 100) / 100
    const converted = val * exchangeRate
    if (roundingMode === 'round') {
      return Math.round(converted)
    }
    return Math.round(converted * 100) / 100
  }

  const updates = mappedItems.map(item => {
    const rawPrice = item.price ? parseFloat(item.price) : undefined
    const rawMsrp = item.msrp ? parseFloat(item.msrp) : undefined
    const basePrice = (rawPrice && rawPrice > 0) ? rawPrice : (rawMsrp || 49.90)
    const redPrice = parseFloat(item.reducedPrice!)

    return {
      sku: item.marketplaceSku,
      marketplaceProductId: item.marketplaceProductId || undefined,
      price: convertCurrency(basePrice),
      reducedPrice: convertCurrency(redPrice),
      msrp: convertCurrency(rawMsrp || basePrice),
      saleStartDate: item.saleStartDate ? new Date(item.saleStartDate) : null,
      saleEndDate: item.saleEndDate ? new Date(item.saleEndDate) : null,
      stock: item.stock ? parseFloat(item.stock) : undefined
    }
  })

  await adapter.updateListings(auth.activeCompanyId, updates)

  revalidatePath('/products')
  revalidatePath('/products/settings')

  return { success: true, count: updates.length }
}

export async function toggleProductPreorder(productId: string, isPreorder: boolean) {
  const auth = await requireAuth()

  const [product] = await db
    .select({ id: products.id, sku: products.sku, currentStock: products.currentStock })
    .from(products)
    .where(and(eq(products.id, productId), eq(products.companyId, auth.activeCompanyId)))
    .limit(1)

  if (!product) {
    throw new Error('Produkt nicht gefunden.')
  }

  await db
    .update(products)
    .set({ isPreorder, updatedAt: new Date() })
    .where(eq(products.id, productId))

  // Trigger sync in the background so all marketplaces get the adjusted stock immediately
  const { pushUpdatesToMarketplaces } = await import('@/workers/product-sync')
  const runPush = async () => {
    try {
      await pushUpdatesToMarketplaces(auth.activeCompanyId, [{
        sku: product.sku,
        stock: Math.max(0, parseInt(product.currentStock || '0', 10))
      }])
    } catch (error) {
      console.error('[toggleProductPreorder] Background sync failed:', error)
    }
  }
  try {
    after(runPush)
  } catch {
    runPush().catch(console.error)
  }

  revalidatePath('/products')
  revalidatePath(`/products/${productId}`)

  return { success: true, isPreorder }
}

export async function bulkToggleProductPreorder(productIds: string[], isPreorder: boolean) {
  const auth = await requireAuth()

  if (!productIds || productIds.length === 0) {
    return { success: true, count: 0 }
  }

  const affectedProducts = await db
    .select({ id: products.id, sku: products.sku, currentStock: products.currentStock })
    .from(products)
    .where(and(eq(products.companyId, auth.activeCompanyId), inArray(products.id, productIds)))

  if (affectedProducts.length === 0) {
    return { success: true, count: 0 }
  }

  await db
    .update(products)
    .set({ isPreorder, updatedAt: new Date() })
    .where(and(eq(products.companyId, auth.activeCompanyId), inArray(products.id, productIds)))

  // Push updates for all affected products
  const { pushUpdatesToMarketplaces } = await import('@/workers/product-sync')
  const runPush = async () => {
    try {
      const updates = affectedProducts.map(p => ({
        sku: p.sku,
        stock: Math.max(0, parseInt(p.currentStock || '0', 10))
      }))
      await pushUpdatesToMarketplaces(auth.activeCompanyId, updates)
    } catch (error) {
      console.error('[bulkToggleProductPreorder] Background sync failed:', error)
    }
  }
  try {
    after(runPush)
  } catch {
    runPush().catch(console.error)
  }

  revalidatePath('/products')

  return { success: true, count: affectedProducts.length }
}

export async function savePreorderMarketplaceConfig(
  config: { integrationId: string; allowPreorder: boolean }[],
  syncPreorderProducts: boolean = true
) {
  const auth = await requireAuth()

  for (const item of config) {
    const [integration] = await db
      .select()
      .from(marketplaceIntegrations)
      .where(
        and(
          eq(marketplaceIntegrations.id, item.integrationId),
          eq(marketplaceIntegrations.companyId, auth.activeCompanyId)
        )
      )
      .limit(1)

    if (!integration) continue

    const existingMetadata = (integration.metadata as Record<string, any>) || {}
    const existingProductSync = existingMetadata.productSync || {}

    const updatedProductSync = {
      ...existingProductSync,
      enabled: existingProductSync.enabled !== false,
      allowPreorder: item.allowPreorder,
    }

    const productSyncJson = JSON.stringify(updatedProductSync)

    await db
      .update(marketplaceIntegrations)
      .set({
        metadata: sql`jsonb_set(COALESCE(${marketplaceIntegrations.metadata}, '{}'::jsonb), '{productSync}', ${productSyncJson}::jsonb, true)`,
        updatedAt: new Date(),
      })
      .where(eq(marketplaceIntegrations.id, item.integrationId))
  }

  if (syncPreorderProducts) {
    // Sync all products currently on pre-order so that the new allowPreorder configuration takes effect
    const preorderProducts = await db
      .select({
        sku: products.sku,
        currentStock: products.currentStock,
        price: products.price,
        reducedPrice: products.reducedPrice,
        msrp: products.msrp,
        saleStartDate: products.saleStartDate,
        saleEndDate: products.saleEndDate
      })
      .from(products)
      .where(
        and(
          eq(products.companyId, auth.activeCompanyId),
          eq(products.isPreorder, true)
        )
      )

    if (preorderProducts.length > 0) {
      const { pushUpdatesToMarketplaces } = await import('@/workers/product-sync')
      const runPush = async () => {
        try {
          const updates = preorderProducts.map(p => ({
            sku: p.sku,
            stock: Math.max(0, parseInt(p.currentStock || '0', 10)),
            price: p.price ? parseFloat(p.price) : undefined,
            reducedPrice: p.reducedPrice ? parseFloat(p.reducedPrice) : undefined,
            msrp: p.msrp ? parseFloat(p.msrp) : undefined,
            saleStartDate: p.saleStartDate,
            saleEndDate: p.saleEndDate
          }))
          await pushUpdatesToMarketplaces(auth.activeCompanyId, updates)
        } catch (error) {
          console.error('[savePreorderMarketplaceConfig] Sync failed:', error)
        }
      }
      try {
        after(runPush)
      } catch {
        runPush().catch(console.error)
      }
    }
  }

  revalidatePath('/products')
  revalidatePath('/products/settings')

  return { success: true }
}


