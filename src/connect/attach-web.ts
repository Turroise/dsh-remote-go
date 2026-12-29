/** Attach to an already running remote DSH web: resolve its port and launch token from the host's attach URL,
 *  the dsh_web URL file (~/.dsh/run/dsh-web.url), a configured remote log (including ~/.dsh/run/dsh-web.log), or
 *  the last dsh web: line, validate the token with an HTTP probe, and never launch or stop a remote process. */
import type { RemoteDeps, Store } from '../context.js'
import { errors } from '../errors.js'
import type { HostRuntime } from '../host-runtime.js'
import { isTokenAcceptedStatus, isTokenRejectedStatus, isUiUp, remoteHttpTokenStatus } from '../remote-proc.js'
import { parseWebLine } from '../remote-web/resolve.js'
import { attachModeOf } from '../settings.js'
import { isLoopbackHost, isPid, messageOf, shellQuote } from '../util.js'

export interface AttachedWebTarget {
  port: number
  token: string
  source: 'url' | 'log'
  /** The remote port as declared by the URL/log line (always equals port). */
  urlHost: string
}

function failAttach(zh: string, en: string, technical: string): never {
  throw errors.attachFailed({ zh, en }, { technical })
}

/** Actionable error for a launch token the live remote rejected (401/403): usually a stale dsh_web/URL-file token after a restart. */
export function throwAttachTokenRejected(context: {
  status?: number | null
  source?: string
  port?: number | null
}): never {
  const status = isPid(Number(context.status)) ? String(context.status) : '401/403'
  failAttach(
    `远端 DSH 拒绝了附着的 launch token（HTTP ${status}）：token 可能已随远端实例重启或 token 轮换而过期。请重新获取当前 launch URL（例如从 dsh_web 管理的实例运行 dsh_web url，或读取当前的 ~/.dsh/run/dsh-web.url / dsh-web.log），更新附着配置后重试；remote-go 不会停止或重启已有实例。`,
    `The existing remote DSH rejected the attach launch token (HTTP ${status}); the token is probably stale after a remote restart or token rotation. Re-read or re-enter the current launch URL (for example run dsh_web url for a dsh_web-managed instance, or read the current ~/.dsh/run/dsh-web.url / dsh-web.log) and retry. remote-go will not stop or restart the existing instance.`,
    `reason=token-rejected status=${status} source=${context.source ?? 'unknown'} port=${context.port ?? 'unknown'}`,
  )
}

function attachLogPath(runtime: HostRuntime): string {
  const raw = runtime.entry.attach?.logPath ?? ''
  const home = typeof runtime.facts?.home === 'string' ? runtime.facts.home.replace(/\/$/, '') : ''
  if (raw === '~') return home || raw
  if (raw.startsWith('~/')) return home ? `${home}/${raw.slice(2)}` : raw.slice(2)
  return raw
}

/** Read dsh_web's URL file as well as the configured log: dsh_web keeps a one-line URL file next to dsh-web.log. */
export function buildAttachLogReadCommand(path: string): string {
  return `set -u
# remote-go: attach log read
P=${shellQuote(path)}
if [ -r "$P" ]; then
  LINE=$(grep 'dsh web:' "$P" 2>/dev/null | tail -n 1 || true)
  if [ -n "$LINE" ]; then printf 'FILE:%s\n' "$LINE"; fi
  RAW=$(head -n 1 "$P" 2>/dev/null || true)
  if [ -n "$RAW" ]; then printf 'RAW:%s\n' "$RAW"; fi
fi
D=$(dirname "$P")
U="$D/dsh-web.url"
if [ "$U" != "$P" ] && [ -r "$U" ]; then printf 'URLFILE:%s\n' "$(head -n 1 "$U" 2>/dev/null || true)"; fi`
}

function candidateFromLine(rawLine: string, path: string): AttachedWebTarget | null {
  const text = rawLine.trim()
  if (text === '') return null
  const web = parseWebLine(text)
  if (web !== null) {
    if (!isLoopbackHost(web.host)) {
      failAttach(
        `远端日志里的地址不是回环地址（${web.host}），无法安全地经 SSH 隧道访问。`,
        `The remote log advertised a non-loopback host (${web.host}); it cannot be reached safely through the SSH tunnel.`,
        'reason=log-non-loopback',
      )
    }
    if (!isPid(web.port) || web.port > 65535) {
      failAttach(
        '远端日志里的 dsh web: 行没有合法端口。',
        'The dsh web: line in the remote log has no valid port.',
        'reason=log-port',
      )
    }
    if (!web.token) {
      failAttach(
        `远端日志 ${path} 中的地址不含 launch token，无法完成远端界面鉴权。`,
        `The address in the remote log ${path} carries no launch token, so the remote UI cannot be authenticated.`,
        'reason=token-missing',
      )
    }
    return { port: web.port, token: web.token, source: 'log', urlHost: web.host }
  }
  if (!/^https?:\/\//i.test(text)) return null
  let parsed: URL
  try {
    parsed = new URL(text)
  } catch {
    return null
  }
  if (parsed.protocol !== 'http:') return null
  const host = parsed.hostname.replace(/^\[|\]$/g, '')
  if (!isLoopbackHost(host)) {
    failAttach(
      `远端文件 ${path} 里的地址不是回环地址（${host}），无法安全地经 SSH 隧道访问。`,
      `The URL in the remote file ${path} is not a loopback address (${host}); it cannot be reached safely through the SSH tunnel.`,
      'reason=log-non-loopback',
    )
  }
  const port = parsed.port ? Number(parsed.port) : 80
  if (!isPid(port) || port > 65535) {
    failAttach(
      `远端文件 ${path} 里的 launch URL 没有合法端口。`,
      `The launch URL in the remote file ${path} has no valid port.`,
      'reason=log-port',
    )
  }
  const token = parsed.searchParams.get('token') ?? ''
  if (!token) {
    failAttach(
      `远端文件 ${path} 中的 launch URL 不含 token，无法完成远端界面鉴权。`,
      `The launch URL in the remote file ${path} carries no token, so the remote UI cannot be authenticated.`,
      'reason=token-missing',
    )
  }
  return { port, token, source: 'log', urlHost: host }
}

export function parseAttachCandidates(stdout: unknown, path: string): AttachedWebTarget[] {
  const candidates: AttachedWebTarget[] = []
  const seen = new Set<string>()
  for (const rawLine of String(stdout ?? '').split(/\r?\n/)) {
    const marker = /^(?:FILE|RAW|URLFILE):(.*)$/.exec(rawLine)
    const value = marker ? marker[1] : rawLine
    const target = candidateFromLine(value, path)
    if (target === null) continue
    const key = `${target.port}:${target.token}`
    if (seen.has(key)) continue
    seen.add(key)
    candidates.push(target)
  }
  return candidates
}

export async function resolveAttachWeb(ctx: Store & RemoteDeps, runtime: HostRuntime): Promise<AttachedWebTarget> {
  const mode = attachModeOf(runtime.entry)
  const ssh = runtime.ssh
  if (!ssh || ssh.connected !== true) throw errors.network()
  if (mode === 'url') {
    const configured = runtime.entry.attach?.url
    if (typeof configured !== 'string' || configured.trim() === '') {
      failAttach(
        '附着模式需要远端 DSH 的 launch URL。',
        'Attach mode needs the launch URL of the existing remote DSH.',
        'reason=url-missing',
      )
    }
    let parsed: URL
    try {
      parsed = new URL(configured)
    } catch {
      failAttach('附着的 launch URL 格式不合法。', 'The attach launch URL is not valid.', 'reason=url-invalid')
    }
    if (parsed.protocol !== 'http:') {
      failAttach(
        '附着的 launch URL 必须是 http://127.0.0.1 形式。',
        'The attach launch URL must use http:// on loopback.',
        'reason=url-non-http',
      )
    }
    const host = parsed.hostname.replace(/^\[|\]$/g, '')
    if (!isLoopbackHost(host)) {
      failAttach(
        '附着的 launch URL 必须指向远端回环地址（127.0.0.1），才能安全地经 SSH 隧道访问。',
        'The attach launch URL must point at the remote loopback address (127.0.0.1) so it can be reached through the SSH tunnel.',
        'reason=url-non-loopback',
      )
    }
    const port = parsed.port ? Number(parsed.port) : 80
    if (!isPid(port) || port > 65535) {
      failAttach(
        '附着的 launch URL 没有合法的端口。',
        'The attach launch URL does not carry a valid port.',
        'reason=url-port',
      )
    }
    let token = runtime.attachToken
    if (!token && ctx.secrets && typeof ctx.secrets.getAttachToken === 'function') {
      token = await ctx.secrets.getAttachToken(runtime.id)
    }
    if (!token) {
      failAttach(
        '附着模式已经保存了 URL，但没有可用的 launch token；请重新填写包含 ?token=... 的 launch URL，或改用远端日志路径模式。',
        'The attach URL is saved but no launch token is available; enter the launch URL again with its ?token=... query, or use the remote log-file mode.',
        'reason=token-missing',
      )
    }
    const tokenStatus = await remoteHttpTokenStatus(ssh, port, token, { timeoutSec: 5 })
    if (isTokenRejectedStatus(tokenStatus)) {
      throwAttachTokenRejected({ status: tokenStatus, source: 'url', port })
    }
    return { port, token, source: 'url', urlHost: host }
  }
  if (mode === 'log') {
    const raw = runtime.entry.attach?.logPath
    if (typeof raw !== 'string' || raw.trim() === '') {
      failAttach(
        '日志附着模式需要远端日志文件路径。',
        'Log attach mode needs a remote log file path.',
        'reason=logpath-missing',
      )
    }
    const path = attachLogPath(runtime)
    let output = ''
    try {
      const result = await ssh.exec(buildAttachLogReadCommand(path), {
        timeoutMs: 15_000,
      })
      output = String(result?.stdout ?? '')
    } catch (error) {
      failAttach(
        `无法读取远端日志文件 ${path}：${messageOf(error)}`,
        `Could not read the remote log file ${path}: ${messageOf(error)}`,
        `reason=log-read-failed path=${path} cause=${messageOf(error)}`,
      )
    }
    const sidecar = `${path.slice(0, path.lastIndexOf('/') + 1)}dsh-web.url`
    const candidates = parseAttachCandidates(output, path)
    if (candidates.length === 0) {
      const logPathMention = path === sidecar ? sidecar : `${path} 或同目录的 dsh-web.url`
      const enMention = path === sidecar ? sidecar : `${path} or the sibling dsh-web.url`
      failAttach(
        `远端日志 ${logPathMention} 中没有找到可用的 'dsh web:' 启动地址行或 token URL。`,
        `No usable 'dsh web:' launch line or token URL was found in ${enMention}.`,
        `reason=log-line-missing path=${path}`,
      )
    }
    let unvalidated: AttachedWebTarget | null = null
    const rejected: number[] = []
    for (const candidate of candidates) {
      const status = await remoteHttpTokenStatus(ssh, candidate.port, candidate.token, { timeoutSec: 5 })
      if (isTokenAcceptedStatus(status)) return candidate
      if (isTokenRejectedStatus(status)) {
        rejected.push(status)
        continue
      }
      if (unvalidated === null) unvalidated = candidate
    }
    if (unvalidated !== null) return unvalidated
    throwAttachTokenRejected({
      status: rejected[0] ?? null,
      source: 'log',
      port: candidates[0]?.port ?? null,
    })
  }
  failAttach(
    '只有 url 或 log 附着模式才能解析已有远端 DSH。',
    'Only url or log attach mode can resolve an existing remote DSH.',
    'reason=not-attach-mode',
  )
}

/** Confirm the remote DSH answers on its remote loopback port before using it. */
export async function verifyAttachReachable(ctx: RemoteDeps, runtime: HostRuntime, port: number): Promise<void> {
  if (!runtime.ssh || runtime.ssh.connected !== true) throw errors.network()
  let status: number | null = null
  try {
    status = await ctx.deps.remoteStatus(runtime.ssh, port, { timeoutSec: 5 })
  } catch {
    status = null
  }
  if (!isUiUp(status)) {
    failAttach(
      `已配置的远端 DSH 地址 127.0.0.1:${port} 没有响应（HTTP ${status ?? '无'}）。`,
      `The configured existing remote DSH at 127.0.0.1:${port} did not respond (HTTP ${status ?? 'none'}).`,
      `reason=remote-unreachable port=${port} status=${status ?? 'none'}`,
    )
  }
}
