import { closeSync, existsSync, mkdirSync, openSync, readdirSync, readSync, statSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { HttpError } from './types.ts'
import type { ProjectMode } from '../../redx-dsh/src/roles.ts'

export type CredentialKind = 'password' | 'key' | 'token'
export type CredentialScope = 'global' | 'project' | 'task'

export interface TaskCredential {
  id: string
  projectId: string
  taskKey: string
  graphId: string
  user: string
  secret: string
  kind: CredentialKind
  createdAt: number
  updatedAt: number
}

export interface CredentialInput {
  user?: string
  secret: string
  kind?: CredentialKind
}

const JWT_RE = /^eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}$/
const FLAG_RE = /^(?:flag|ctf|tsec)\{[^}\r\n]{4,}\}$/i
const NON_SECRET_NOTE_RE = /\((?:[^)]*(?:user\s+only|not\s+disclosed|no\s+password|unknown|仅用户名|未泄露|未知|无密码)[^)]*)\)|\b(?:password\s+not\s+(?:disclosed|found|known)|user\s+only|not\s+disclosed)\b/i
const VALID_KINDS = new Set<CredentialKind>(['password', 'key', 'token'])

/** Global shared credential dictionary by default; `REDX_CREDENTIAL_SCOPE` still allows narrowing to `project` or `task`. */
export function resolveCredentialScope(_mode: ProjectMode, envValue = process.env.REDX_CREDENTIAL_SCOPE): CredentialScope {
  const raw = envValue?.trim().toLowerCase()
  if (raw === 'global' || raw === 'project' || raw === 'task') return raw
  return 'global'
}

export function parseBulkCredentialsText(
  text: string,
  defaults: { kind?: CredentialKind } = {},
): CredentialInput[] {
  const kind = defaults.kind ?? 'password'
  const items: CredentialInput[] = []
  const seen = new Set<string>()
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim()
    if (!line || line.startsWith('#')) continue
    let user = ''
    let secret = line
    const sep = line.indexOf(':')
    if (sep >= 0 && kind !== 'key') {
      user = line.slice(0, sep).trim()
      secret = line.slice(sep + 1).trim()
    }
    if (!secret) continue
    const key = `${user}\0${secret}`
    if (seen.has(key)) continue
    seen.add(key)
    items.push({ user, secret, kind })
  }
  return items
}

export function normalizeCredentialInput(input: CredentialInput): {
  user: string
  secret: string
  kind: CredentialKind
} {
  const kind = input.kind ?? 'password'
  if (!VALID_KINDS.has(kind)) throw new HttpError(422, `Invalid credential kind: ${kind}`)
  const user = (input.user ?? '').trim()
  if (user.length > 128 || /[\r\n\x00]/.test(user)) throw new HttpError(422, 'Invalid credential username')
  const rawSecret = typeof input.secret === 'string' ? input.secret : ''
  const secret = rawSecret.trim()
  if (!secret) throw new HttpError(422, 'Credential secret must be non-empty')
  const maxLen = kind === 'key' ? 4096 : 256
  if (secret.length > maxLen) throw new HttpError(422, `Credential secret exceeds ${maxLen} chars`)
  if (kind !== 'key' && /[\r\n\x00]/.test(secret)) throw new HttpError(422, 'Non-key credential secret cannot contain newlines or NUL bytes')
  if (JWT_RE.test(secret)) throw new HttpError(422, 'Transient JWT tokens do not belong in the credential store')
  if (FLAG_RE.test(secret)) throw new HttpError(422, 'Flag strings do not belong in the credential store')
  if (kind !== 'key' && NON_SECRET_NOTE_RE.test(secret)) throw new HttpError(422, 'Descriptive notes do not belong in the credential store')
  return { user, secret, kind }
}

/** Minimal model-facing credential list: all credentials with no count cap and no metadata noise. */
export function formatCredentialsList(creds: TaskCredential[]): Array<{
  user?: string
  secret: string
  kind?: Exclude<CredentialKind, 'password'>
}> {
  return creds.map(c => ({
    ...(c.user ? { user: c.user } : {}),
    secret: c.secret,
    ...(c.kind !== 'password' ? { kind: c.kind } : {}),
  }))
}

export const isNegativeFactTitle = (title: string): boolean =>
  /^(?:否定|排除|未发现|无法|无效|不可达|不可用|均失败|未命中)|(?:0\s*命中|全部失败|未命中|否定确认|不可达|不可用|not found|all failed)/i.test(title.trim())

export const CREDS_FILENAME = '.redx-creds.txt'

export function formatCredentialsFileContent(creds: TaskCredential[]): string {
  const rows = [...new Set(creds.filter(c => c.kind !== 'key').map(c => (c.user ? `${c.user}:${c.secret}` : c.secret)))]
  return rows.length ? rows.join('\n') + '\n' : ''
}

/** Materializes plaintext user:secret pairs for direct consumption by bash scripts via $DSH_CREDS_FILE. */
export function writeCredentialsFile(cwd: string, creds: TaskCredential[]): string | null {
  const content = formatCredentialsFileContent(creds)
  if (!content) return null
  mkdirSync(cwd, { recursive: true })
  const file = path.join(cwd, CREDS_FILENAME)
  writeFileSync(file, content, { mode: 0o600 })
  return file
}

const LOG_EXT_RE = /\.(?:log|out|txt)$/i
const HIT_LINE_CI_RE = /(?:\b(?:HIT|FOUND|SUCCESS|AUTHENTICATED|CRACKED|PWNED)\b|(?:flag|ctf|tsec)\{[^}\r\n]{4,}\}|login\s+success|valid\s+cred(?:ential)?s?|\b(?:password|passwd|pwd)\s*[:=]\s*\S+)/i
const HIT_OK_CS_RE = /(?:\S+:\S+\s+OK\b|\bOK\s*:\s*\S+)/
const NOISE_LINE_RE = /^(?:\s*#|\s*\[?(?:debug|info)\]?\s*(?:trying|testing|checking|0\s*hits?)\b|.*\b(?:failed|invalid|denied|401|403|404|timeout|refused|0\s*命中)\b|.*HTTP\/\d(?:\.\d)?\s+\d{3}\b|\s*(?:GET|POST|PUT|HEAD|DELETE|PATCH|OPTIONS)\s+\S+\s+HTTP\/)/i
const TAIL_READ_BYTES = 64 * 1024

interface CandidateLogFile { name: string; full: string; labelPrefix: string; mtimeMs: number; size: number }

function collectDirLogs(dir: string, labelPrefix: string, maxAgeMs: number, nowMs: number): CandidateLogFile[] {
  let entries
  try { entries = readdirSync(dir, { withFileTypes: true }) } catch { return [] }
  const files: CandidateLogFile[] = []
  for (const e of entries) {
    if (!e.isFile() || e.name === CREDS_FILENAME || !LOG_EXT_RE.test(e.name)) continue
    const full = path.join(dir, e.name)
    try {
      const st = statSync(full)
      if (st.size > 0 && nowMs - st.mtimeMs <= maxAgeMs) {
        files.push({ name: e.name, full, labelPrefix, mtimeMs: st.mtimeMs, size: st.size })
      }
    } catch { /* ignore vanished file */ }
  }
  return files
}

function readTailUtf8(full: string, size: number): string | null {
  let fd: number | undefined
  try {
    const start = Math.max(0, size - TAIL_READ_BYTES)
    const length = size - start
    fd = openSync(full, 'r')
    const buf = Buffer.allocUnsafe(length)
    let read = 0
    while (read < length) {
      const n = readSync(fd, buf, read, length - read, start + read)
      if (n <= 0) break
      read += n
    }
    let text = buf.subarray(0, read).toString('utf8')
    if (start > 0) {
      const firstNl = text.indexOf('\n')
      if (firstNl >= 0) text = text.slice(firstNl + 1)
    }
    return text
  } catch {
    return null
  } finally {
    if (fd !== undefined) {
      try { closeSync(fd) } catch { /* ignore close error */ }
    }
  }
}

function scanLogFiles(files: CandidateLogFile[], out: string[], seen: Set<string>, maxLines: number) {
  for (const file of files) {
    if (out.length >= maxLines) return
    const text = readTailUtf8(file.full, file.size)
    if (!text || text.includes('\x00')) continue
    const lines = text.split(/\r?\n/)
    // Scan from the tail first so late-arriving hits after job_kill / wrap-up are always captured.
    for (let i = lines.length - 1; i >= 0 && out.length < maxLines; i--) {
      const line = lines[i].trim()
      if (!line || line.length > 260) continue
      if (!(HIT_LINE_CI_RE.test(line) || HIT_OK_CS_RE.test(line)) || NOISE_LINE_RE.test(line)) continue
      const entry = `${file.labelPrefix}${file.name}: ${line}`
      if (seen.has(line)) continue
      seen.add(line)
      out.push(entry)
    }
  }
}

/** Harvests high-signal HIT/OK/flag lines from recent workspace logs (and optionally sibling Runs of the same task). */
export function harvestWorkspaceHits(
  cwd: string,
  options: { includeSelf?: boolean; includeSiblings?: boolean; maxLines?: number; maxChars?: number; maxAgeMs?: number } = {},
): string[] {
  const includeSelf = options.includeSelf ?? true
  const includeSiblings = options.includeSiblings ?? false
  const maxLines = options.maxLines ?? 12
  const maxChars = options.maxChars ?? 1500
  const maxAgeMs = options.maxAgeMs ?? 2 * 60 * 60 * 1000
  const nowMs = Date.now()
  const results: string[] = []
  const seen = new Set<string>()

  if (includeSelf && existsSync(cwd)) {
    const selfFiles = collectDirLogs(cwd, '', maxAgeMs, nowMs)
      .sort((a, b) => b.mtimeMs - a.mtimeMs)
      .slice(0, 12)
    scanLogFiles(selfFiles, results, seen, maxLines)
  }

  if (includeSiblings && results.length < maxLines) {
    const parent = path.dirname(cwd)
    const selfBase = path.basename(cwd)
    let siblings: import('node:fs').Dirent[] = []
    try { siblings = readdirSync(parent, { withFileTypes: true }) } catch { siblings = [] }
    // Do NOT filter or truncate sibling dirs by directory mtime: appending to an existing log file
    // from an orphan process does not update the parent directory's mtime on POSIX.
    const siblingFiles: CandidateLogFile[] = []
    for (const e of siblings) {
      if (!e.isDirectory() || e.name === selfBase || !e.name.startsWith('run-')) continue
      siblingFiles.push(...collectDirLogs(path.join(parent, e.name), `../${e.name}/`, maxAgeMs, nowMs))
    }
    siblingFiles.sort((a, b) => b.mtimeMs - a.mtimeMs)
    scanLogFiles(siblingFiles.slice(0, 16), results, seen, maxLines)
  }

  let total = 0
  const bounded: string[] = []
  for (const item of results) {
    if (total + item.length + 1 > maxChars) break
    bounded.push(item)
    total += item.length + 1
  }
  return bounded
}
