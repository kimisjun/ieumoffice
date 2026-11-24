import { readFile, unlink } from 'node:fs/promises'
import type { TokenVault } from '@genoffice/google-drive'
import { linuxKeyringSeals, type SafeStorageLike } from '../ai-secrets'
import { atomicWriteFile } from '../atomic-write'

/**
 * The operating system's encryption for one secret (Electron safeStorage:
 * DPAPI on Windows, the keychain on macOS). Injected so tests run without
 * Electron.
 */
export interface SecretCipher {
  /** whether a seal is worth attempting at all (see `driveTokenSeals`) */
  available(): boolean
  encrypt(text: string): Buffer
  decrypt(bytes: Buffer): string
}

/**
 * What is actually known about whether safeStorage really protects a sealed
 * value here.
 */
export type SealReadiness =
  /** a real seal or open succeeded here, or this platform's passive probe says yes */
  | 'ready'
  /** nothing has shown either way yet — macOS before the first real seal or open */
  | 'unknown'
  /** this PC does not protect sealed values: the passive probe says no, or a real seal failed */
  | 'unavailable'

/**
 * What is known about whether safeStorage really protects the Drive token
 * here. Windows (DPAPI) and macOS (the keychain) do. On Linux without a keyring
 * Chromium reports encryption as available but uses `basic_text`, a key built
 * into the program, so the token would only look sealed: that counts as no
 * encryption.
 *
 * macOS answers `unknown` without asking safeStorage: on macOS
 * `isEncryptionAvailable` is not a passive check but loads or creates the
 * "Chromium Safe Storage" keychain item on its first call (OSCryptImpl::
 * IsEncryptionAvailable → GetEncryptionKey → KeychainPassword), which with no
 * usable keychain prompts and blocks the main thread. `unknown` is not `ready`
 * — readiness on macOS is earned by an actual successful seal or open (the key
 * is initialized when a token is actually sealed or opened), never assumed from
 * the platform alone; `safeStorageMcpCodec` records that evidence. A screen
 * must not report `unknown` as verified usable; sealing attempts still go ahead
 * while it is only `unknown`, so an ordinary explicit save on a healthy Mac
 * works exactly as before.
 */
export function driveTokenSeals(storage: SafeStorageLike, platform: NodeJS.Platform): SealReadiness {
  if (platform === 'darwin') return 'unknown'
  if (!storage.isEncryptionAvailable()) return 'unavailable'
  if (platform === 'linux') return linuxKeyringSeals(storage) ? 'ready' : 'unavailable'
  return 'ready'
}

interface VaultFile {
  version: 1
  /** base64 of the encrypted refresh token */
  token: string
}

/**
 * The Drive refresh token in `google-drive.json` in the data folder, always
 * encrypted. Where encryption is not available nothing is written and the
 * connection lasts only until the app closes (decision 0033): the token can
 * change every Drive file, so it is never kept as plain text.
 */
export function createDriveVault(filePath: string, cipher: SecretCipher): TokenVault {
  return {
    async load() {
      try {
        const raw = JSON.parse(await readFile(filePath, 'utf8')) as Partial<VaultFile>
        if (raw.version !== 1 || typeof raw.token !== 'string' || !cipher.available()) return null
        const token = cipher.decrypt(Buffer.from(raw.token, 'base64'))
        return token || null
      } catch {
        // missing, unreadable, or encrypted by another user or PC
        return null
      }
    },
    async save(refreshToken) {
      if (!cipher.available()) return false
      const file: VaultFile = {
        version: 1,
        token: cipher.encrypt(refreshToken).toString('base64'),
      }
      try {
        await atomicWriteFile(filePath, Buffer.from(JSON.stringify(file), 'utf8'))
        return true
      } catch {
        return false
      }
    },
    async clear() {
      await unlink(filePath).catch(() => {})
    },
  }
}
