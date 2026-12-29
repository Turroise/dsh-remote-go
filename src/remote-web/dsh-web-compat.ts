/** Compatibility bridge for the host-side `dsh_web` wrapper when this plugin itself launches the remote DSH on port 3080.
 *
 * `dsh_web status` resolves a URL through the pair `~/.dsh/run/dsh-web.url` (one URL, mode 0600) and the last token URL in
 * `~/.dsh/run/dsh-web.log`; its `resolve_url` rejects a URL file unless the same token is also the current token in that log.
 * This module mirrors this plugin's own launch URL into both files atomically, but only for a plugin-launched 3080 instance
 * and only after proving any different existing URL is not a live foreign (dsh_web/tmux-managed) instance. Attach mode
 * never calls it, and cleanup only touches files whose ownership marker still names this plugin's pid and URL. */
import type { RemoteLayout } from '../layout.js'
import { isTokenAcceptedStatus, isTokenRejectedStatus, remoteHttpTokenStatus } from '../remote-proc.js'
import type { SshPort } from '../ssh-port.js'
import { isPid, messageOf, shellQuote } from '../util.js'

/** The default remote DSH web port used by `dsh_web`; other ports cannot be mirrored into its fixed files. */
export const DSH_WEB_COMPAT_PORT = 3080

export interface DshWebCompatPaths {
  urlFile: string
  logFile: string
  markerFile: string
}

export interface DshWebCompatResult {
  status: 'written' | 'skipped-foreign' | 'skipped-unknown' | 'skipped-changed' | 'not-applicable' | 'failed'
  message: string
}

export interface DshWebCompatOptions {
  pid?: number | null
  port: number
  token: string
  url?: string
  timeoutSec?: number
}

export function dshWebCompatPaths(layout: RemoteLayout): DshWebCompatPaths {
  return {
    urlFile: `${layout.stateHome}/run/dsh-web.url`,
    logFile: `${layout.stateHome}/run/dsh-web.log`,
    markerFile: `${layout.root}/dsh-web-compat.json`,
  }
}

export function buildDshWebUrl(port: number, token: string): string {
  return `http://127.0.0.1:${port}/?token=${encodeURIComponent(token)}`
}

export function buildDshWebCompatReadCommand(layout: RemoteLayout): string {
  const paths = dshWebCompatPaths(layout)
  return `set -u
# remote-go: dsh_web compat read
U=${shellQuote(paths.urlFile)}
M=${shellQuote(paths.markerFile)}
if [ -r "$U" ]; then printf 'URL:'; head -n 1 "$U" 2>/dev/null || true; else echo "URL-MISSING"; fi
if [ -r "$M" ]; then printf 'MARKER:'; head -c 8192 "$M" 2>/dev/null || true; echo; fi`
}

export interface DshWebCompatReadResult {
  existingUrl: string | null
}

export function parseDshWebCompatRead(stdout: unknown): DshWebCompatReadResult {
  const text = String(stdout ?? '')
  const line = /^URL:(.*)$/m.exec(text)
  const existingUrl = line && line[1].trim() !== '' ? line[1].trim() : null
  return { existingUrl }
}

export function buildDshWebCompatWriteCommand(
  layout: RemoteLayout,
  input: { url: string; expectedOld: string; pid: number; marker: string },
): string {
  const paths = dshWebCompatPaths(layout)
  return `set -eu
# remote-go: dsh_web compat write
umask 077
ROOT=${shellQuote(layout.root)}
RUN_DIR=${shellQuote(`${layout.stateHome}/run`)}
U=${shellQuote(paths.urlFile)}
L=${shellQuote(paths.logFile)}
M=${shellQuote(paths.markerFile)}
NEW=${shellQuote(input.url)}
OLD=${shellQuote(input.expectedOld)}
mkdir -p "$RUN_DIR" "$ROOT"
CURRENT=""
if [ -r "$U" ]; then CURRENT=$(head -n 1 "$U" 2>/dev/null || true); fi
if [ "$CURRENT" != "$OLD" ] && [ "$CURRENT" != "$NEW" ]; then
  echo "CHANGED"
  exit 3
fi
TMP="$U.tmp.$$"
printf '%s\n' "$NEW" > "$TMP"
chmod 600 "$TMP"
mv -f "$TMP" "$U"
chmod 600 "$U"
LAST=""
if [ -r "$L" ]; then
  LAST=$(grep -oE 'http://[^[:space:]]+[?&]token=[A-Za-z0-9._~%+=-]+' "$L" 2>/dev/null | tail -n 1 || true)
fi
if [ "$LAST" != "$NEW" ]; then
  printf '\n%s\n' "dsh web: $NEW" >> "$L"
fi
chmod 600 "$L" 2>/dev/null || true
TMPM="$M.tmp.$$"
printf '%s\n' ${shellQuote(input.marker)} > "$TMPM"
chmod 600 "$TMPM"
mv -f "$TMPM" "$M"
chmod 600 "$M" 2>/dev/null || true
echo "WRITTEN"`
}

function tokenFromUrl(raw: string): { port: number; token: string } | null {
  try {
    const parsed = new URL(raw)
    if (parsed.protocol !== 'http:') return null
    const host = parsed.hostname.replace(/^\[|\]$/g, '')
    if (host !== '127.0.0.1' && host !== 'localhost') return null
    const port = parsed.port ? Number(parsed.port) : 80
    const token = parsed.searchParams.get('token') ?? ''
    if (!isPid(port) || port > 65535 || token === '') return null
    return { port, token }
  } catch {
    return null
  }
}

/** Mirror a plugin-launched 3080 DSH launch URL into dsh_web's files. Best-effort: every failure is a typed status, never a throw. */
export async function syncDshWebCompat(
  ssh: SshPort,
  layout: RemoteLayout,
  options: DshWebCompatOptions,
): Promise<DshWebCompatResult> {
  if (Number(options.port) !== DSH_WEB_COMPAT_PORT) {
    return {
      status: 'not-applicable',
      message: `launch port ${options.port} is not dsh_web\'s ${DSH_WEB_COMPAT_PORT}; dsh-web files left untouched`,
    }
  }
  if (typeof options.token !== 'string' || options.token === '') {
    return { status: 'failed', message: 'launch token is empty; dsh-web files left untouched' }
  }
  // Always use dsh_web's canonical loopback host/port shape so its resolve_url regex and token compare both match.
  const newUrl = buildDshWebUrl(DSH_WEB_COMPAT_PORT, options.token)
  try {
    const read = await ssh.exec(buildDshWebCompatReadCommand(layout), { timeoutMs: 15_000 })
    const existing = parseDshWebCompatRead(read.stdout).existingUrl
    if (existing !== null && existing !== newUrl) {
      const parsed = tokenFromUrl(existing)
      const sameInstance = parsed !== null && parsed.port === DSH_WEB_COMPAT_PORT && parsed.token === options.token
      if (!sameInstance) {
        if (parsed === null) {
          // An unparsable/foreign URL entry is stale rather than a usable live URL: replacing it is safe.
        } else {
          const status = await remoteHttpTokenStatus(ssh, parsed.port, parsed.token, {
            timeoutSec: options.timeoutSec ?? 5,
          })
          if (status !== null && isTokenAcceptedStatus(status)) {
            return {
              status: 'skipped-foreign',
              message:
                'existing dsh-web.url points to a live DSH (different token/port); left it and dsh-web.log untouched',
            }
          }
          if (status === null || !isTokenRejectedStatus(status)) {
            return {
              status: 'skipped-unknown',
              message: `existing dsh-web.url could not be proven stale (HTTP ${status ?? 'none'}); left it and dsh-web.log untouched`,
            }
          }
          // 401/403 against the existing URL: that token no longer opens a live instance, so the stale entry may be replaced.
        }
      }
    }
    const pid = Number(options.pid)
    const marker = JSON.stringify({
      pid: isPid(pid) ? pid : 0,
      port: DSH_WEB_COMPAT_PORT,
      url: newUrl,
      writtenAt: new Date().toISOString(),
    })
    const script = buildDshWebCompatWriteCommand(layout, {
      url: newUrl,
      expectedOld: existing ?? '',
      pid: isPid(pid) ? pid : 0,
      marker,
    })
    const written = await ssh.exec(script, { timeoutMs: 15_000 })
    const output = String(written.stdout ?? '')
    if (output.includes('WRITTEN')) {
      return {
        status: 'written',
        message: 'wrote dsh-web.url/log/marker atomically (0600) for dsh_web status compatibility',
      }
    }
    if (output.includes('CHANGED')) {
      return { status: 'skipped-changed', message: 'dsh-web.url changed while syncing; left it untouched' }
    }
    return {
      status: 'failed',
      message: `dsh-web.url sync did not confirm the write (code ${written.code ?? 'none'}): ${String(written.stderr ?? '').slice(0, 160)}`,
    }
  } catch (error) {
    return { status: 'failed', message: `dsh-web.url sync failed: ${messageOf(error)}` }
  }
}
