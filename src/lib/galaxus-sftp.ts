import path from 'path'
import type SftpClient from 'ssh2-sftp-client'
import type { GalaxusIntegrationConfig } from './galaxus-config'
import { normalizeSftpDir } from './galaxus-config'

const MAX_PARALLEL_SESSIONS_PER_ACCOUNT = 2 // Galaxus max is 5; keep conservative headroom
const AUTH_COOLDOWN_MS = 15 * 60 * 1000 // Avoid 3-hour Galaxus IP block on repeated bad credentials
const DEFAULT_CONNECT_TIMEOUT_MS = 15_000
const DEFAULT_OPERATION_TIMEOUT_MS = 30_000

/**
 * Modern SSH algorithms compliant with Digitec Galaxus (SHA1 KEX & 3des-cbc removed 15.12.2026).
 */
export const GALAXUS_SSH_ALGORITHMS = {
  kex: [
    'curve25519-sha256',
    'curve25519-sha256@libssh.org',
    'ecdh-sha2-nistp256',
    'ecdh-sha2-nistp384',
    'ecdh-sha2-nistp521',
    'diffie-hellman-group-exchange-sha256',
    'diffie-hellman-group16-sha512',
    'diffie-hellman-group14-sha256',
  ],
  cipher: [
    'aes128-gcm@openssh.com',
    'aes256-gcm@openssh.com',
    'chacha20-poly1305@openssh.com',
    'aes128-ctr',
    'aes192-ctr',
    'aes256-ctr',
  ],
  hmac: ['hmac-sha2-256-etm@openssh.com', 'hmac-sha2-256'],
  serverHostKey: [
    'ssh-ed25519',
    'ecdsa-sha2-nistp256',
    'ecdsa-sha2-nistp384',
    'ecdsa-sha2-nistp521',
    'rsa-sha2-256',
    'rsa-sha2-512',
  ],
} as const

export interface GalaxusSftpRemoteEntry {
  name: string
  type: string
  size: number
  modifyTime: number
}

export interface GalaxusSftpClientLike {
  list(remoteDir: string): Promise<GalaxusSftpRemoteEntry[]>
  get(remotePath: string): Promise<Buffer>
  put(input: Buffer, remotePath: string): Promise<unknown>
  rename(fromPath: string, toPath: string): Promise<unknown>
  posixRename?(fromPath: string, toPath: string): Promise<unknown>
  delete(remotePath: string, noErrorOK?: boolean): Promise<unknown>
  exists(remotePath: string): Promise<string | boolean>
  stat(remotePath: string): Promise<{ size: number }>
  mkdir?(remoteDir: string, recursive?: boolean): Promise<unknown>
  end(): Promise<unknown>
}

export interface GalaxusSftpConnectionResult {
  success: boolean
  message: string
  directories?: {
    path: string
    label: string
    exists: boolean
    fileCount?: number
  }[]
}

const activeSessionCounts = new Map<string, number>()
const sessionWaitQueues = new Map<string, Array<() => void>>()
const authFailureTimestamps = new Map<string, number>()

function getAccountKey(config: Pick<GalaxusIntegrationConfig, 'host' | 'port' | 'username'>): string {
  return `${config.host.toLowerCase()}:${config.port}:${config.username}`
}

export function isSftpAuthError(err: unknown): boolean {
  const msg = (err instanceof Error ? err.message : String(err)).toLowerCase()
  return (
    msg.includes('all configured authentication methods failed') ||
    msg.includes('authentication failed') ||
    msg.includes('auth fail') ||
    msg.includes('permission denied') ||
    msg.includes('bad passphrase') ||
    msg.includes('cannot parse privatekey') ||
    msg.includes('unsupported key format')
  )
}

export function clearGalaxusAuthCooldown(
  config: Pick<GalaxusIntegrationConfig, 'host' | 'port' | 'username'>
): void {
  authFailureTimestamps.delete(getAccountKey(config))
}

async function acquireSessionSlot(accountKey: string): Promise<void> {
  const current = activeSessionCounts.get(accountKey) || 0
  if (current < MAX_PARALLEL_SESSIONS_PER_ACCOUNT) {
    activeSessionCounts.set(accountKey, current + 1)
    return
  }

  await new Promise<void>((resolve) => {
    const queue = sessionWaitQueues.get(accountKey) || []
    queue.push(resolve)
    sessionWaitQueues.set(accountKey, queue)
  })
  activeSessionCounts.set(accountKey, (activeSessionCounts.get(accountKey) || 0) + 1)
}

function releaseSessionSlot(accountKey: string): void {
  const current = activeSessionCounts.get(accountKey) || 0
  activeSessionCounts.set(accountKey, Math.max(0, current - 1))
  const queue = sessionWaitQueues.get(accountKey)
  if (queue && queue.length > 0) {
    const next = queue.shift()
    if (next) next()
  }
}

export function joinSftpPath(dir: string, fileName: string): string {
  const cleanDir = normalizeSftpDir(dir, '/')
  const cleanFile = fileName.replace(/^\/+/, '')
  return cleanDir === '/' ? `/${cleanFile}` : path.posix.join(cleanDir, cleanFile)
}

export class GalaxusSftpTransport {
  constructor(
    private readonly config: GalaxusIntegrationConfig,
    private readonly clientFactory?: () => Promise<GalaxusSftpClientLike>
  ) {}

  private validateCredentials(): void {
    if (!this.config.host) {
      throw new Error('Galaxus SFTP Host fehlt.')
    }
    if (!this.config.username) {
      throw new Error('Galaxus SFTP Benutzername fehlt.')
    }
    if (!this.config.password && !this.config.sshPrivateKey) {
      throw new Error('Galaxus SFTP Passwort oder SSH Private Key fehlt.')
    }
  }

  private async createConnectedClient(options?: { bypassAuthCooldown?: boolean }): Promise<GalaxusSftpClientLike> {
    this.validateCredentials()

    const accountKey = getAccountKey(this.config)
    if (!options?.bypassAuthCooldown) {
      const lastFail = authFailureTimestamps.get(accountKey)
      if (lastFail && Date.now() - lastFail < AUTH_COOLDOWN_MS) {
        const remainingMin = Math.ceil((AUTH_COOLDOWN_MS - (Date.now() - lastFail)) / 60_000)
        throw new Error(
          `Galaxus SFTP Auth-Schutz aktiv (noch ${remainingMin} Min.), um eine 3-Stunden-IP-Sperre zu vermeiden. Bitte Zugangsdaten prüfen und Verbindung manuell testen.`
        )
      }
    }

    if (this.clientFactory) {
      return await this.clientFactory()
    }

    const { default: SftpClientCtor } = await import('ssh2-sftp-client')
    const client = new SftpClientCtor('galaxus-sftp')

    const connectConfig: Parameters<SftpClient['connect']>[0] = {
      host: this.config.host,
      port: this.config.port || 22,
      username: this.config.username,
      readyTimeout: DEFAULT_CONNECT_TIMEOUT_MS,
      retries: 0, // Never auto-retry inside ssh2-sftp-client to avoid IP ban on auth errors
      // Galaxus rotates host keys annually; accept host key automatically as documented
      hostVerifier: () => true,
      algorithms: GALAXUS_SSH_ALGORITHMS as unknown as NonNullable<Parameters<SftpClient['connect']>[0]['algorithms']>,
    }

    if (this.config.sshPrivateKey) {
      connectConfig.privateKey = this.config.sshPrivateKey
      if (this.config.sshPassphrase) {
        connectConfig.passphrase = this.config.sshPassphrase
      }
    }
    if (this.config.password) {
      connectConfig.password = this.config.password
    }

    try {
      await client.connect(connectConfig)
      authFailureTimestamps.delete(accountKey)
      return client as unknown as GalaxusSftpClientLike
    } catch (err) {
      try {
        await client.end()
      } catch {}
      if (isSftpAuthError(err)) {
        authFailureTimestamps.set(accountKey, Date.now())
      }
      throw err
    }
  }

  /**
   * Executes an SFTP operation inside a bounded session slot and ensures cleanup.
   */
  async withSession<T>(
    fn: (client: GalaxusSftpClientLike) => Promise<T>,
    options?: { bypassAuthCooldown?: boolean; maxTransientRetries?: number }
  ): Promise<T> {
    const accountKey = getAccountKey(this.config)
    const maxRetries = options?.maxTransientRetries ?? 0
    let lastError: unknown

    for (let attempt = 0; attempt <= maxRetries; attempt++) {
      await acquireSessionSlot(accountKey)
      let client: GalaxusSftpClientLike | null = null
      try {
        client = await this.createConnectedClient({ bypassAuthCooldown: options?.bypassAuthCooldown })
        const result = await Promise.race([
          fn(client),
          new Promise<never>((_, reject) =>
            setTimeout(() => reject(new Error('Galaxus SFTP operation timed out.')), DEFAULT_OPERATION_TIMEOUT_MS)
          ),
        ])
        return result
      } catch (err) {
        lastError = err
        if (isSftpAuthError(err) || attempt >= maxRetries) {
          throw err
        }
        const backoffMs = (attempt + 1) * 1500
        await new Promise((resolve) => setTimeout(resolve, backoffMs))
      } finally {
        if (client) {
          try {
            await client.end()
          } catch {}
        }
        releaseSessionSlot(accountKey)
      }
    }

    throw lastError instanceof Error ? lastError : new Error(String(lastError))
  }

  /**
   * Tests SFTP login & directory visibility without retries (protects against IP block).
   */
  async testConnection(): Promise<GalaxusSftpConnectionResult> {
    try {
      const directories = await this.withSession(
        async (client) => {
          const checks: { path: string; label: string }[] = [
            { path: this.config.ediInboundDir, label: 'EDI Eingang (dg2partner)' },
            { path: this.config.ediOutboundDir, label: 'EDI Ausgang (partner2dg)' },
            { path: this.config.productFeedDir, label: 'Produkt- & Angebots-Feeds' },
          ]

          const results: GalaxusSftpConnectionResult['directories'] = []
          for (const check of checks) {
            const exists = Boolean(await client.exists(check.path))
            let fileCount: number | undefined
            if (exists) {
              try {
                const entries = await client.list(check.path)
                fileCount = entries.filter((e) => e.type !== 'd').length
              } catch {
                fileCount = undefined
              }
            }
            results.push({
              path: check.path,
              label: check.label,
              exists,
              fileCount,
            })
          }
          return results
        },
        { bypassAuthCooldown: true, maxTransientRetries: 0 }
      )

      clearGalaxusAuthCooldown(this.config)

      const missingDirs = (directories || []).filter((d) => !d.exists).map((d) => d.path)
      const msg =
        missingDirs.length === 0
          ? 'SFTP-Verbindung zu Galaxus erfolgreich hergestellt! Alle konfigurierten Verzeichnisse wurden gefunden.'
          : `SFTP-Login erfolgreich! Hinweis: Folgende Verzeichnisse existieren noch nicht oder haben abweichende Pfade: ${missingDirs.join(', ')}`

      return {
        success: true,
        message: msg,
        directories,
      }
    } catch (err) {
      const rawMsg = err instanceof Error ? err.message : String(err)
      if (isSftpAuthError(err)) {
        return {
          success: false,
          message: `SFTP-Authentifizierung fehlgeschlagen (keine automatischen Wiederholungen wegen 3h-IP-Sperr-Schutz): ${rawMsg}`,
        }
      }
      return {
        success: false,
        message: `SFTP-Verbindung fehlgeschlagen: ${rawMsg}`,
      }
    }
  }

  /**
   * Atomically uploads a file using a `tmp_` prefix, verifies byte length, and renames to target.
   * Retries up to 2 times on transient transfer/verification failures (never on auth failures).
   */
  async uploadFileAtomic(
    remoteDir: string,
    fileName: string,
    content: Buffer | string,
    options?: { overwrite?: boolean; existingClient?: GalaxusSftpClientLike }
  ): Promise<{ remotePath: string; bytes: number }> {
    const buffer = Buffer.isBuffer(content) ? content : Buffer.from(content, 'utf8')
    const finalPath = joinSftpPath(remoteDir, fileName)
    const tmpPath = joinSftpPath(remoteDir, `tmp_${fileName}`)
    const overwrite = options?.overwrite !== false

    const executeUpload = async (client: GalaxusSftpClientLike) => {
      // Ensure tmp file does not linger from an interrupted transfer
      try {
        await client.delete(tmpPath, true)
      } catch {}

      await client.put(buffer, tmpPath)
      const tmpStat = await client.stat(tmpPath)
      if (Number(tmpStat.size) !== buffer.length) {
        try {
          await client.delete(tmpPath, true)
        } catch {}
        throw new Error(
          `Upload-Verifikation fehlgeschlagen für ${tmpPath}: erwartet ${buffer.length} Bytes, erhalten ${tmpStat.size} Bytes.`
        )
      }

      if (typeof client.posixRename === 'function') {
        await client.posixRename(tmpPath, finalPath)
      } else {
        if (overwrite) {
          const targetExists = await client.exists(finalPath)
          if (targetExists) {
            await client.delete(finalPath, true)
          }
        }
        await client.rename(tmpPath, finalPath)
      }

      const finalStat = await client.stat(finalPath)
      if (Number(finalStat.size) !== buffer.length) {
        throw new Error(
          `Ziel-Verifikation fehlgeschlagen für ${finalPath}: erwartet ${buffer.length} Bytes, erhalten ${finalStat.size} Bytes.`
        )
      }

      return { remotePath: finalPath, bytes: buffer.length }
    }

    if (options?.existingClient) {
      return await executeUpload(options.existingClient)
    }

    return await this.withSession(executeUpload, { maxTransientRetries: 2 })
  }

  /**
   * Lists non-directory files inside `remoteDir` matching an optional predicate.
   */
  async listFiles(
    remoteDir: string,
    filter?: (entry: GalaxusSftpRemoteEntry) => boolean,
    existingClient?: GalaxusSftpClientLike
  ): Promise<GalaxusSftpRemoteEntry[]> {
    const run = async (client: GalaxusSftpClientLike) => {
      const entries = await client.list(normalizeSftpDir(remoteDir, '/'))
      return entries.filter((e) => e.type !== 'd' && (!e.name.startsWith('tmp_')) && (!filter || filter(e)))
    }
    if (existingClient) return await run(existingClient)
    return await this.withSession(run, { maxTransientRetries: 1 })
  }

  async downloadFile(remotePath: string, existingClient?: GalaxusSftpClientLike): Promise<Buffer> {
    const run = async (client: GalaxusSftpClientLike) => {
      const res = await client.get(remotePath)
      return Buffer.isBuffer(res) ? res : Buffer.from(res as string | Uint8Array)
    }
    if (existingClient) return await run(existingClient)
    return await this.withSession(run, { maxTransientRetries: 1 })
  }

  async deleteFile(remotePath: string, existingClient?: GalaxusSftpClientLike): Promise<void> {
    const run = async (client: GalaxusSftpClientLike) => {
      await client.delete(remotePath, true)
    }
    if (existingClient) {
      await run(existingClient)
      return
    }
    await this.withSession(run, { maxTransientRetries: 1 })
  }
}

export type SftpClientType = SftpClient
