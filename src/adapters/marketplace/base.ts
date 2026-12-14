// ============================================================================
// MARKETPLACE ADAPTER — Base Interface
// All marketplace connectors implement this interface (Adapter Pattern).
// ============================================================================

export type MarketplaceOrderItem = {
  sku?: string
  asin?: string
  title: string
  quantity: number
  unitPrice: number
  taxRate?: number
}

export type MarketplaceAddress = {
  name: string
  company?: string
  addressAddition?: string
  phone?: string
  street: string
  city: string
  state?: string
  zip: string
  country: string
}

export type MarketplaceProduct = {
  marketplaceProductId?: string
  sku: string
  title: string
  price?: number
  stock?: number
  rawPayload?: unknown
}

export type NormalizedOrder = {
  marketplaceOrderId: string
  marketplace: string
  purchaseDate: Date
  buyer: {
    name: string
    email?: string
    phone?: string
  }
  shippingAddress: MarketplaceAddress
  currency: string
  items: MarketplaceOrderItem[]
  totalAmount: number
  taxAmount: number
  totalWeight?: number // total weight in kg
  fulfillmentType?: 'MFN' | 'FBA'
  rawPayload: unknown // preserved verbatim for audit trail
}

export type NormalizedQuestion = {
  externalQuestionId: string
  marketplace: string
  status: 'open' | 'in_progress' | 'answered' | 'closed'
  questionType: 'product' | 'order' | 'general'
  customerName: string
  customerEmail?: string
  productSku?: string
  productTitle?: string
  marketplaceProductId?: string
  marketplaceOrderId?: string
  orderId?: string
  subject: string
  questionText: string
  deadlineAt?: Date
  slaHours?: number
  createdAt: Date
  rawPayload?: unknown
}

export type AnswerQuestionResult = {
  success: boolean
  messageId?: string
  error?: string
}

export interface MarketplaceAdapter {
  readonly marketplace: NormalizedOrder['marketplace']
  /**
   * Fetch all unshipped orders for the given date range.
   * Adapters are responsible for pagination internally.
   */
  fetchUnshippedOrders(companyId: string, options?: { fromDate?: string, toDate?: string }): Promise<NormalizedOrder[]>
  
  /**
   * Confirm shipment for an order on the marketplace.
   */
  confirmShipment?(
    marketplaceOrderId: string, 
    trackingNumber: string, 
    carrier: string, 
    returnTrackingNumber?: string,
    rawOrderPayload?: unknown,
    returnAddressCarrierId?: string
  ): Promise<void>

  /**
   * Upload an invoice PDF to the marketplace.
   */
  uploadInvoice?(
    marketplaceOrderId: string,
    pdfBuffer: Buffer,
    fileName: string
  ): Promise<boolean>

  /**
   * Fetches the official invoice PDF from the marketplace.
   */
  getInvoice?(
    marketplaceOrderId: string,
    rawOrderPayload?: unknown
  ): Promise<Buffer | { pdfBuffer: Buffer; receiptNumber?: string } | null>

  /**
   * Retrieves a list of available receipts (e.g. using fromDate) to avoid querying per order.
   */
  getAvailableReceipts?(
    fromDate: Date
  ): Promise<{ receiptNumber: string; salesOrderId: string; receiptType: string }[]>

  /**
   * Fetches the official credit note PDF from the marketplace.
   */
  getCreditNote?(
    marketplaceOrderId: string,
    rawOrderPayload?: unknown
  ): Promise<Buffer | { pdfBuffer: Buffer; receiptNumber?: string } | null>

  /**
   * Fetches the official delivery note PDF from the marketplace.
   */
  getDeliveryNote?(
    marketplaceOrderId: string,
    rawOrderPayload?: unknown
  ): Promise<Buffer>

  /**
   * Refunds an order (full or partial) on the marketplace.
   */
  refundOrder?(
    marketplaceOrderId: string,
    refundItems: { sku: string; quantity: number; title?: string }[],
    rawOrderPayload?: unknown
  ): Promise<boolean>

  /**
   * Applies a pure price reduction (Teilerstattung) without physical return.
   */
  applyPriceReduction?(
    marketplaceOrderId: string,
    positionItemId: string,
    amount: number,
    reason: string
  ): Promise<void>


  /**
   * Cancels an order or items on the marketplace (e.g. unfulfilled pre-orders or cancellations).
   */
  cancelOrder?(
    marketplaceOrderId: string,
    rawOrderPayload?: unknown,
    items?: { sku?: string | null; quantity?: number | string }[],
    reason?: string
  ): Promise<{ success: boolean; message?: string }>

  /**
   * Fetch products from the marketplace for inventory mapping.
   */
  fetchProducts?(
    companyId: string,
    onProgress?: (progress: number, total: number, message: string) => Promise<void>
  ): Promise<MarketplaceProduct[]>

  /**
   * Sync inventory and/or prices back to the marketplace.
   */
  updateListings?(
    companyId: string, 
    updates: { sku: string; marketplaceProductId?: string; stock?: number; price?: number; reducedPrice?: number; fallbackPrice?: number; msrp?: number; saleStartDate?: Date | null; saleEndDate?: Date | null; gpsrDetails?: any; }[]
  ): Promise<void | any>

  /**
   * Marks a return as received on the marketplace if applicable.
   */
  receiveReturnItems?(
    marketplaceOrderId: string,
    refundItems: { sku: string; quantity: number }[],
    rawOrderPayload?: unknown
  ): Promise<boolean | 'ACCEPTED'>

  /**
   * Fetch open customer questions or inquiries from the marketplace.
   */
  fetchOpenQuestions?(companyId: string, options?: { fromDate?: string }): Promise<NormalizedQuestion[]>

  /**
   * Send an answer to a customer inquiry on the marketplace.
   */
  answerQuestion?(
    companyId: string,
    question: NormalizedQuestion,
    answerText: string,
    context?: any
  ): Promise<AnswerQuestionResult>
}
