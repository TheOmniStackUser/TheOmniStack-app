import { returnsReportQueue } from './returns-report'
import { db } from '@/db/client'
import { companies } from '@/db/schema'
import { marketplaceSyncQueue } from './marketplace-sync'
import { dunningQueue } from './dunning'
import { eq } from 'drizzle-orm'

/**
 * Sets up repeatable jobs (CRON) for all active companies.
 * This should be called once when the app starts or via a management CLI.
 */
export async function setupScheduledReports() {
  console.log('⏰ Setting up scheduled returns reports...')
  
  const allCompanies = await db.select({ id: companies.id, name: companies.name }).from(companies)
  
  for (const company of allCompanies) {
    const jobId = `daily-returns-${company.id}`
    
    // Schedule for 18:00 every day
    await returnsReportQueue.add(
      'daily-returns-report',
      { companyId: company.id },
      {
        jobId,
        repeat: {
          pattern: '0 18 * * *', // 18:00
        },
        removeOnComplete: true,
      }
    )
    console.log(`   - Scheduled 18:00 report for ${company.name}`)
  }
}

/**
 * Sets up 12-hourly repeatable invoice sync jobs for all companies where enabled.
 */
export async function setupHourlyInvoiceSyncs() {
  console.log('⏰ Setting up scheduled 12-hourly invoice syncs...')

  // Clean up any existing repeatable hourly invoice sync jobs from the queue
  try {
    const repeatableJobs = await marketplaceSyncQueue.getRepeatableJobs()
    for (const job of repeatableJobs) {
      if (job.key?.includes('hourly-invoice-sync')) {
        await marketplaceSyncQueue.removeRepeatableByKey(job.key)
        console.log(`   - Cleared old repeatable invoice sync job: ${job.key}`)
      }
    }
  } catch (err) {
    console.error('[Scheduler] Failed to clear old repeatable invoice sync jobs:', err)
  }

  await marketplaceSyncQueue.add(
    'hourly-invoice-sync',
    { companyId: 'all' }, // special marker for all companies
    {
      jobId: 'hourly-invoice-sync',
      repeat: {
        pattern: '0 */12 * * *', // every 12 hours
        tz: 'Europe/Berlin',
      },
      removeOnComplete: true,
      attempts: 3,
      backoff: { type: 'exponential', delay: 5000 },
    }
  )
  console.log(`   - Scheduled 12-hourly invoice sync at minute 0 (Europe/Berlin)`)
}

import { generateIntervalTimes } from '@/lib/sync-schedule'

/**
 * Sets up daily repeatable marketplace sync jobs for all companies where enabled.
 */
export async function setupScheduledSyncs() {
  console.log('⏰ Setting up scheduled daily marketplace syncs...')
  
  // Clean up any existing repeatable marketplace sync jobs from the queue
  try {
    const repeatableJobs = await marketplaceSyncQueue.getRepeatableJobs()
    const client = await marketplaceSyncQueue.client
    for (const job of repeatableJobs) {
      const redisKey = `${marketplaceSyncQueue.toKey('repeat')}:${job.key}:${job.next}`
      const jobData = await client.hgetall(redisKey)
      let jobId: string | null = null
      let jobName: string = job.name
      if (jobData && jobData.opts) {
        try {
          const opts = JSON.parse(jobData.opts)
          jobId = opts.repeat?.jobId || opts.jobId || null
        } catch (e) {}
      }

      if (jobName === 'daily-marketplace-sync' || jobId?.startsWith('daily-sync-')) {
        await marketplaceSyncQueue.removeRepeatableByKey(job.key)
        console.log(`   - Cleared old repeatable sync job: ${jobId || job.key}`)
      }
    }

    // Also remove any existing delayed jobs created for daily sync
    try {
      const delayedJobs = await marketplaceSyncQueue.getDelayed()
      for (const delayedJob of delayedJobs) {
        if (delayedJob.name === 'daily-marketplace-sync') {
          await delayedJob.remove()
          console.log(`   - Removed old delayed sync job on scheduler startup: ${delayedJob.id}`)
        }
      }
    } catch (e) {
      console.warn('[Scheduler] Could not clear delayed jobs:', e)
    }
  } catch (err) {
    console.error('[Scheduler] Failed to clear old repeatable sync jobs:', err)
  }

  // Fetch all companies where daily sync is enabled
  const activeSyncCompanies = await db
    .select({
      id: companies.id,
      name: companies.name,
      fetchOrdersDaily: companies.fetchOrdersDaily,
      fetchOrdersScheduleMode: companies.fetchOrdersScheduleMode,
      fetchOrdersInterval: companies.fetchOrdersInterval,
      fetchOrdersBusinessHoursStart: companies.fetchOrdersBusinessHoursStart,
      fetchOrdersBusinessHoursEnd: companies.fetchOrdersBusinessHoursEnd,
      fetchOrdersTime: companies.fetchOrdersTime,
      fetchOrdersTimes: companies.fetchOrdersTimes,
      fetchOrdersMarketplaces: companies.fetchOrdersMarketplaces,
    })
    .from(companies)
    .where(eq(companies.fetchOrdersDaily, true))

  for (const company of activeSyncCompanies) {
    if (!company.fetchOrdersMarketplaces || company.fetchOrdersMarketplaces.length === 0) {
      continue
    }

    let rawTimes: string[] = []
    if (company.fetchOrdersScheduleMode === 'interval') {
      rawTimes = generateIntervalTimes(
        parseInt(company.fetchOrdersInterval || '60', 10),
        company.fetchOrdersBusinessHoursStart || '08:00',
        company.fetchOrdersBusinessHoursEnd || '18:00'
      )
    } else {
      rawTimes = Array.isArray(company.fetchOrdersTimes) && company.fetchOrdersTimes.length > 0
        ? company.fetchOrdersTimes
        : [company.fetchOrdersTime || '03:00']
    }

    const validTimes = Array.from(
      new Set(rawTimes.filter((t) => typeof t === 'string' && /^([01]\d|2[0-3]):[0-5]\d$/.test(t.trim())))
    ).sort()

    if (validTimes.length === 0) {
      validTimes.push('03:00')
    }

    for (const time of validTimes) {
      const [hourStr, minuteStr] = time.split(':')
      const hour = parseInt(hourStr || '0', 10)
      const minute = parseInt(minuteStr || '0', 10)
      const cronPattern = `${minute} ${hour} * * *`
      const formattedHour = hour.toString().padStart(2, '0')
      const formattedMinute = minute.toString().padStart(2, '0')
      const jobId = `daily-sync-${company.id}-${formattedHour}${formattedMinute}`

      await marketplaceSyncQueue.add(
        'daily-marketplace-sync',
        { companyId: company.id },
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
      console.log(`   - Scheduled daily sync at ${time} (Europe/Berlin) for company: ${company.name}`)
    }
  }
}

/**
 * Sets up the daily dunning (Mahnwesen) check for all companies.
 * Runs every morning at 08:00 Europe/Berlin.
 */
export async function setupDunningSchedule() {
  console.log('⏰ Setting up daily dunning check...')

  // Clean up old repeatable dunning jobs first
  try {
    const repeatableJobs = await dunningQueue.getRepeatableJobs()
    for (const job of repeatableJobs) {
      if (job.key?.includes('dunning-daily')) {
        await dunningQueue.removeRepeatableByKey(job.key)
        console.log(`   - Cleared old repeatable dunning job: ${job.key}`)
      }
    }
  } catch (err) {
    console.error('[Scheduler] Failed to clear old dunning jobs:', err)
  }

  await dunningQueue.add(
    'daily-dunning-check',
    {}, // no companyId = runs for all companies
    {
      jobId: 'dunning-daily',
      repeat: {
        pattern: '0 8 * * *', // 08:00 every day
        tz: 'Europe/Berlin',
      },
      removeOnComplete: true,
    }
  )
  console.log('   - Scheduled daily dunning check at 08:00 (Europe/Berlin)')
}

/**
 * Sets up a 15-minute periodic check for the system status.
 */
export async function setupSystemStatusCheck() {
  console.log('⏰ Setting up system status check (every 15 minutes)...')
  
  const { systemStatusQueue } = await import('./system-status-check')
  
  try {
    const repeatableJobs = await systemStatusQueue.getRepeatableJobs()
    for (const job of repeatableJobs) {
      if (job.key?.includes('system-status-periodic')) {
        await systemStatusQueue.removeRepeatableByKey(job.key)
      }
    }
  } catch (err) {
    console.error('[Scheduler] Failed to clear old system status jobs:', err)
  }

  await systemStatusQueue.add(
    'system-status-periodic',
    {},
    {
      jobId: 'system-status-periodic',
      repeat: {
        pattern: '*/15 * * * *', // every 15 minutes
      },
      removeOnComplete: true,
    }
  )
  console.log('   - Scheduled system status check (every 15 minutes)')
}

/**
 * Sets up a 30-minute periodic Auto-Abruf for marketplace customer inquiries.
 */
export async function setupScheduledQuestionsSync() {
  console.log('⏰ Setting up scheduled marketplace questions auto-fetch (every 30 minutes)...')

  try {
    const repeatableJobs = await marketplaceSyncQueue.getRepeatableJobs()
    for (const job of repeatableJobs) {
      if (job.name === 'auto-questions-sync' || job.key?.includes('questions-sync')) {
        await marketplaceSyncQueue.removeRepeatableByKey(job.key)
        console.log(`   - Cleared old questions sync job: ${job.key}`)
      }
    }
  } catch (err) {
    console.error('[Scheduler] Failed to clear old questions sync jobs:', err)
  }

  await marketplaceSyncQueue.add(
    'auto-questions-sync',
    { companyId: 'all' },
    {
      jobId: 'auto-questions-sync',
      repeat: {
        pattern: '*/30 * * * *', // every 30 minutes
        tz: 'Europe/Berlin',
      },
      removeOnComplete: true,
      attempts: 3,
      backoff: { type: 'exponential', delay: 10000 },
    }
  )
  console.log('   - Scheduled questions auto-fetch every 30 minutes (Europe/Berlin)')
}

/**
 * Sets up Galaxus (DE) SFTP schedules:
 * - Stage 1 StockPricingData CSV every 30 minutes
 * - Stage 2 ProductData/MediaData/SpecificationData CSV every 12 hours
 * - Inbound EDI (ORDP/CANP/RETP) polling every 30 minutes
 */
export async function setupScheduledGalaxusSyncs() {
  console.log('⏰ Setting up Galaxus (DE) SFTP schedules...')

  try {
    const repeatableJobs = await marketplaceSyncQueue.getRepeatableJobs()
    for (const job of repeatableJobs) {
      if (
        job.name === 'galaxus-stock-pricing-sync' ||
        job.name === 'galaxus-product-data-sync' ||
        job.name === 'galaxus-edi-orders-sync'
      ) {
        await marketplaceSyncQueue.removeRepeatableByKey(job.key)
        console.log(`   - Cleared old Galaxus job: ${job.name}`)
      }
    }
  } catch (err) {
    console.error('[Scheduler] Failed to clear old Galaxus jobs:', err)
  }

  await marketplaceSyncQueue.add(
    'galaxus-stock-pricing-sync',
    { companyId: 'all' },
    {
      jobId: 'galaxus-stock-pricing-sync',
      repeat: { pattern: '*/30 * * * *', tz: 'Europe/Berlin' },
      removeOnComplete: true,
      attempts: 1, // Never aggressively retry SFTP auth errors
    }
  )

  await marketplaceSyncQueue.add(
    'galaxus-product-data-sync',
    { companyId: 'all' },
    {
      jobId: 'galaxus-product-data-sync',
      repeat: { pattern: '0 */12 * * *', tz: 'Europe/Berlin' },
      removeOnComplete: true,
      attempts: 1,
    }
  )

  await marketplaceSyncQueue.add(
    'galaxus-edi-orders-sync',
    { companyId: 'all' },
    {
      jobId: 'galaxus-edi-orders-sync',
      repeat: { pattern: '*/30 * * * *', tz: 'Europe/Berlin' },
      removeOnComplete: true,
      attempts: 1,
    }
  )

  console.log('   - Scheduled Galaxus Stage 1 (30m), Stage 2 (12h), and EDI Order Sync (30m)')
}

/**
 * Sets up Secret Sales (Loom) 1-minute order polling.
 * Only shops with `metadata.loom.syncOrders === true`, encrypted API key,
 * and configured base URL are polled.
 */
export async function setupScheduledLoomSyncs() {
  console.log('⏰ Setting up Secret Sales (Loom) order poll schedule (every 1 minute)...')

  try {
    const repeatableJobs = await marketplaceSyncQueue.getRepeatableJobs()
    for (const job of repeatableJobs) {
      if (job.name === 'loom-orders-poll') {
        await marketplaceSyncQueue.removeRepeatableByKey(job.key)
        console.log(`   - Cleared old Loom job: ${job.name}`)
      }
    }
  } catch (err) {
    console.error('[Scheduler] Failed to clear old Loom jobs:', err)
  }

  await marketplaceSyncQueue.add(
    'loom-orders-poll',
    { companyId: 'all' },
    {
      jobId: 'loom-orders-poll',
      repeat: { pattern: '* * * * *', tz: 'Europe/Berlin' },
      removeOnComplete: true,
      attempts: 1,
    }
  )

  console.log('   - Scheduled Loom order poll (every 1 minute)')
}


