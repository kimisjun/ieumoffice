import { existsSync, mkdtempSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { createDriveVault, driveTokenSeals, type SecretCipher } from '../src/main/drive/drive-vault'

/** reversible stand-in for the OS cipher; marks its output so plain text would show */
const cipher = (available = true): SecretCipher => ({
  available: () => available,
  encrypt: (text) => Buffer.from(`enc:${[...text].reverse().join('')}`),
  decrypt: (bytes) => [...bytes.toString().slice(4)].reverse().join(''),
})

describe('createDriveVault', () => {
  it('keeps the token encrypted and reads it back', async () => {
    const file = join(mkdtempSync(join(tmpdir(), 'vault-')), 'google-drive.json')
    const vault = createDriveVault(file, cipher())
    expect(await vault.save('refresh-token-1')).toBe(true)
    expect(readFileSync(file, 'utf8')).not.toContain('refresh-token-1')
    expect(await vault.load()).toBe('refresh-token-1')
    await vault.clear()
    expect(existsSync(file)).toBe(false)
    expect(await vault.load()).toBeNull()
  })

  it('writes nothing when the system cannot encrypt', async () => {
    const file = join(mkdtempSync(join(tmpdir(), 'vault-')), 'google-drive.json')
    const vault = createDriveVault(file, cipher(false))
    expect(await vault.save('refresh-token-1')).toBe(false)
    expect(existsSync(file)).toBe(false)
  })

  it('reads a damaged file as no token', async () => {
    const file = join(mkdtempSync(join(tmpdir(), 'vault-')), 'google-drive.json')
    const vault = createDriveVault(file, {
      ...cipher(),
      decrypt: () => {
        throw new Error('another user')
      },
    })
    await vault.save('x')
    expect(await vault.load()).toBeNull()
  })
})

describe('driveTokenSeals', () => {
  const storage = (available: boolean, backend?: string) => ({
    isEncryptionAvailable: () => available,
    encryptString: (plain: string) => Buffer.from(plain),
    decryptString: (sealed: Buffer) => sealed.toString(),
    getSelectedStorageBackend: () => backend ?? 'unknown',
  })

  it('trusts DPAPI and the keyring — macOS is answered by actual use, not by trust', () => {
    expect(driveTokenSeals(storage(true), 'win32')).toBe('ready')
    expect(driveTokenSeals(storage(true), 'darwin')).toBe('unknown')
  })

  it('macOS says unknown without loading or creating the keychain key', () => {
    // On macOS `isEncryptionAvailable` is no passive probe: its first call loads
    // or creates the "Chromium Safe Storage" keychain item, and with no usable
    // keychain that call prompts and blocks the main thread. macOS therefore
    // answers `unknown` — not `ready`: readiness on macOS is earned by an actual
    // seal or open, never assumed from the platform alone. The key is
    // initialized when a token is actually sealed or opened.
    const probes = (): never => {
      throw new Error('the keychain was asked whether tokens could be sealed')
    }
    expect(driveTokenSeals({ ...storage(true), isEncryptionAvailable: probes }, 'darwin')).toBe('unknown')
  })

  it('needs a real keyring on Linux, not the built-in basic_text key', () => {
    expect(driveTokenSeals(storage(true, 'gnome_libsecret'), 'linux')).toBe('ready')
    expect(driveTokenSeals(storage(true, 'kwallet5'), 'linux')).toBe('ready')
    expect(driveTokenSeals(storage(true, 'basic_text'), 'linux')).toBe('unavailable')
  })

  it('is unavailable wherever encryption is unavailable', () => {
    expect(driveTokenSeals(storage(false), 'win32')).toBe('unavailable')
    expect(driveTokenSeals(storage(false, 'gnome_libsecret'), 'linux')).toBe('unavailable')
  })

  it('macOS unknown is still worth an explicit save — the attempt itself is the evidence', async () => {
    // Conservative readiness must not stop an ordinary explicit save on a
    // healthy Mac: only `unavailable` stops a seal attempt.
    const probes = (): never => {
      throw new Error('the keychain was asked whether tokens could be sealed')
    }
    const file = join(mkdtempSync(join(tmpdir(), 'vault-')), 'google-drive.json')
    const vault = createDriveVault(file, {
      available: () =>
        driveTokenSeals({ ...storage(true), isEncryptionAvailable: probes }, 'darwin') !== 'unavailable',
      encrypt: cipher().encrypt,
      decrypt: cipher().decrypt,
    })
    expect(await vault.save('refresh-token-1')).toBe(true)
    expect(readFileSync(file, 'utf8')).not.toContain('refresh-token-1')
    expect(await vault.load()).toBe('refresh-token-1')
  })
})
