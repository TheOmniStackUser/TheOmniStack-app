import crypto from 'crypto'

const ENCRYPTION_PREFIX = 'enc:v1:'

function getEncryptionKey(): Buffer {
  const rawSecret =
    process.env.GALAXUS_ENCRYPTION_KEY ||
    process.env.INTEGRATION_ENCRYPTION_KEY ||
    process.env.SESSION_SECRET ||
    process.env.NEXTAUTH_SECRET ||
    'omnistack-dev-fallback-key-do-not-use-in-prod'

  return crypto.createHash('sha256').update(rawSecret, 'utf8').digest()
}

export function isEncryptedSecret(value: string | null | undefined): boolean {
  return typeof value === 'string' && value.startsWith(ENCRYPTION_PREFIX)
}

/**
 * Encrypts a plaintext secret using AES-256-GCM with a random 12-byte IV.
 * Returns null if the input is null/undefined/empty.
 */
export function encryptSecret(plaintext: string | null | undefined): string | null {
  if (!plaintext) return null
  if (isEncryptedSecret(plaintext)) return plaintext

  const key = getEncryptionKey()
  const iv = crypto.randomBytes(12)
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv)
  const encrypted = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()])
  const authTag = cipher.getAuthTag()

  return `${ENCRYPTION_PREFIX}${iv.toString('base64')}:${authTag.toString('base64')}:${encrypted.toString('base64')}`
}

/**
 * Decrypts a secret produced by encryptSecret.
 * If the stored value is legacy plaintext (no prefix), returns it as-is.
 */
export function decryptSecret(stored: string | null | undefined): string | null {
  if (!stored) return null
  if (!isEncryptedSecret(stored)) return stored

  const payload = stored.slice(ENCRYPTION_PREFIX.length)
  const parts = payload.split(':')
  if (parts.length !== 3) {
    throw new Error('Ungültiges verschlüsseltes Secret-Format.')
  }

  const [ivB64, tagB64, dataB64] = parts
  const key = getEncryptionKey()
  const iv = Buffer.from(ivB64, 'base64')
  const authTag = Buffer.from(tagB64, 'base64')
  const encrypted = Buffer.from(dataB64, 'base64')

  const decipher = crypto.createDecipheriv('aes-256-gcm', key, iv)
  decipher.setAuthTag(authTag)
  const decrypted = Buffer.concat([decipher.update(encrypted), decipher.final()])
  return decrypted.toString('utf8')
}
