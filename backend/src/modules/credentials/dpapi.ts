import { spawnSync } from 'node:child_process';

export interface CredentialProtector {
  protect(plaintext: string): string;
  unprotect(ciphertext: string): string;
}

const script = [
  "$ErrorActionPreference = 'Stop'",
  'Add-Type -AssemblyName System.Security',
  '$payload = [Console]::In.ReadToEnd() | ConvertFrom-Json',
  '$data = [Convert]::FromBase64String([string]$payload.data)',
  '$scope = [Security.Cryptography.DataProtectionScope]::CurrentUser',
  "if ($payload.operation -eq 'protect') {",
  '  $result = [Security.Cryptography.ProtectedData]::Protect($data, $null, $scope)',
  "} elseif ($payload.operation -eq 'unprotect') {",
  '  $result = [Security.Cryptography.ProtectedData]::Unprotect($data, $null, $scope)',
  '} else {',
  "  throw 'unsupported DPAPI operation'",
  '}',
  '[Console]::Out.Write([Convert]::ToBase64String($result))',
].join('; ');

export class WindowsCurrentUserDpapiProtector implements CredentialProtector {
  private readonly plaintextByCiphertext = new Map<string, string>();

  protect(plaintext: string) {
    return this.run('protect', plaintext, 'base64');
  }

  unprotect(ciphertext: string) {
    const cached = this.plaintextByCiphertext.get(ciphertext);
    if (cached !== undefined) return cached;
    const plaintext = this.run('unprotect', ciphertext);
    this.plaintextByCiphertext.set(ciphertext, plaintext);
    return plaintext;
  }

  private run(operation: 'protect' | 'unprotect', value: string, outputEncoding: BufferEncoding = 'utf8') {
    if (process.platform !== 'win32') throw new Error('Windows DPAPI 凭据保护不可用');
    const input = JSON.stringify({ operation, data: operation === 'protect' ? Buffer.from(value, 'utf8').toString('base64') : value });
    let result;
    try {
      result = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], { input, encoding: 'utf8', maxBuffer: 1024 * 1024, windowsHide: true });
    } catch {
      throw new Error('Windows DPAPI 凭据保护不可用');
    }
    if (result.error || result.status !== 0 || !result.stdout.trim()) throw new Error('Windows DPAPI 凭据保护不可用');
    try {
      return Buffer.from(result.stdout.trim(), 'base64').toString(outputEncoding);
    } catch {
      throw new Error('Windows DPAPI 凭据保护不可用');
    }
  }
}
