import test from 'node:test'
import assert from 'node:assert/strict'
import { remoteLayout } from '../../dist/src/layout.js'
import {
  buildDshWebCompatReadCommand,
  buildDshWebCompatWriteCommand,
  buildDshWebUrl,
  parseDshWebCompatRead,
  syncDshWebCompat,
} from '../../dist/src/remote-web/dsh-web-compat.js'
import { stopRemoteWeb } from '../../dist/src/remote-web/stop.js'
import { FakeSsh, FakeTunnel, createHost, fakeSecretStore, makeTestService, waitFor } from '../helpers/fake-remote.ts'

const LAYOUT = remoteLayout('/home/ubuntu')

function ok(stdout) {
  return { code: 0, signal: null, stdout, stderr: '', timedOut: false }
}

test('dsh_web compat builds an atomic 0600 URL write with marker and log line', () => {
  const url = buildDshWebUrl(3080, 'tok_new')
  assert.equal(url, 'http://127.0.0.1:3080/?token=tok_new')
  const read = buildDshWebCompatReadCommand(LAYOUT)
  assert.match(read, /\/home\/ubuntu\/\.dsh\/run\/dsh-web\.url/)
  assert.match(read, /\/home\/ubuntu\/\.dsh\/remote-go\/dsh-web-compat\.json/)
  const marker = JSON.stringify({ pid: 4242, port: 3080, url, writtenAt: '2026-12-29T00:00:00.000Z' })
  const write = buildDshWebCompatWriteCommand(LAYOUT, {
    url,
    expectedOld: 'http://127.0.0.1:3080/?token=old',
    pid: 4242,
    marker,
  })
  assert.match(write, /umask 077/)
  assert.match(write, /TMP="\$U\.tmp\.\$\$"/)
  assert.match(write, /chmod 600 "\$TMP"/)
  assert.match(write, /mv -f "\$TMP" "\$U"/)
  assert.match(write, /chmod 600 "\$L"/)
  assert.match(write, /dsh web: \$NEW/)
  assert.match(write, /OLD='http:\/\/127\.0\.0\.1:3080\/\?token=old'/)
  assert.match(write, /NEW='http:\/\/127\.0\.0\.1:3080\/\?token=tok_new'/)
  assert.ok(write.indexOf('chmod 600 "$TMP"') < write.indexOf('mv -f "$TMP" "$U"'))
  assert.deepEqual(parseDshWebCompatRead('URL:http://127.0.0.1:3080/?token=x\n'), {
    existingUrl: 'http://127.0.0.1:3080/?token=x',
  })
  assert.deepEqual(parseDshWebCompatRead('URL-MISSING\n'), { existingUrl: null })
})

test('sync skips a live foreign dsh_web URL file and never writes its log', async () => {
  const commands = []
  const ssh = new FakeSsh({
    exec: async (command) => {
      commands.push(command)
      if (command.includes('dsh_web compat read')) return ok('URL:http://127.0.0.1:3081/?token=live-foreign\n')
      if (command.includes('?token=live-foreign')) return ok('303')
      return ok('')
    },
  })
  await ssh.connect()
  const result = await syncDshWebCompat(ssh, LAYOUT, { pid: 4242, port: 3080, token: 'ours' })
  assert.equal(result.status, 'skipped-foreign')
  assert.match(result.message, /left it and dsh-web\.log untouched/)
  assert.ok(!result.message.includes('live-foreign'))
  assert.ok(commands.some((command) => command.includes('?token=live-foreign')))
  assert.ok(commands.every((command) => !command.includes('dsh_web compat write')))
})

test('sync replaces a stale token only after the probe rejects it', async () => {
  const commands = []
  const ssh = new FakeSsh({
    exec: async (command) => {
      commands.push(command)
      if (command.includes('dsh_web compat read')) return ok('URL:http://127.0.0.1:3080/?token=stale-token\n')
      if (command.includes('dsh_web compat write')) return ok('WRITTEN\n')
      if (command.includes('?token=stale-token')) return ok('401')
      return ok('')
    },
  })
  await ssh.connect()
  const result = await syncDshWebCompat(ssh, LAYOUT, { pid: 4242, port: 3080, token: 'fresh-token' })
  assert.equal(result.status, 'written')
  const write = commands.find((command) => command.includes('dsh_web compat write'))
  assert.ok(write, 'the write script must run after a 401 proves the old token stale')
  assert.match(write, /OLD='http:\/\/127\.0\.0\.1:3080\/\?token=stale-token'/)
  assert.match(write, /NEW='http:\/\/127\.0\.0\.1:3080\/\?token=fresh-token'/)
  assert.match(write, /"pid":4242/)
})

test('sync leaves an existing different URL untouched when staleness cannot be proven', async () => {
  const commands = []
  const ssh = new FakeSsh({
    exec: async (command) => {
      commands.push(command)
      if (command.includes('dsh_web compat read')) return ok('URL:http://127.0.0.1:3099/?token=other\n')
      if (command.includes('?token=other')) return ok('')
      return ok('')
    },
  })
  await ssh.connect()
  const result = await syncDshWebCompat(ssh, LAYOUT, { pid: 4242, port: 3080, token: 'ours' })
  assert.equal(result.status, 'skipped-unknown')
  assert.ok(commands.every((command) => !command.includes('dsh_web compat write')))
})

test('sync does not touch dsh_web files for a non-3080 launch port', async () => {
  let calls = 0
  const ssh = new FakeSsh({
    exec: async () => {
      calls += 1
      return ok('')
    },
  })
  await ssh.connect()
  const result = await syncDshWebCompat(ssh, LAYOUT, { pid: 4242, port: 38123, token: 'tok' })
  assert.equal(result.status, 'not-applicable')
  assert.equal(calls, 0)
})

test('a self-launched 3080 remote writes the compatibility URL/log/marker atomically and does not leak the token', async () => {
  const commands = []
  const ssh = (options) =>
    new FakeSsh({
      options,
      exec: async (command) => {
        commands.push(command)
        if (command.includes('dsh_web compat read')) return ok('URL-MISSING\n')
        if (command.includes('dsh_web compat write')) return ok('WRITTEN\n')
        return ok('')
      },
    })
  const t = await makeTestService({
    secrets: fakeSecretStore(),
    sshFactory: ssh,
    startWeb: async () => ({
      pid: 4242,
      port: 3080,
      token: 'self-launch-secret',
      url: 'http://127.0.0.1:3080/?token=self-launch-secret',
      logPath: '/tmp/web.log',
      startedAt: new Date().toISOString(),
      rawLine: '',
      profile: 'web',
      dshHome: '/home/ubuntu/.dsh',
    }),
  })
  try {
    const host = await createHost(t.service, { remotePort: 3080 })
    await t.service.connect(host.id, {})
    await waitFor(() => t.service.snapshot().hosts[0].status === 'connected', { label: 'self-launched 3080 connected' })
    const view = t.service.snapshot().hosts[0]
    const write = commands.find((command) => command.includes('dsh_web compat write'))
    assert.ok(write, 'the launch must sync dsh_web files')
    assert.match(write, /NEW='http:\/\/127\.0\.0\.1:3080\/\?token=self-launch-secret'/)
    assert.match(write, /chmod 600 "\$TMP"/)
    assert.match(write, /mv -f "\$TMP" "\$U"/)
    assert.match(write, /dsh web: \$NEW/)
    assert.match(write, /"pid":4242/)
    assert.ok(!JSON.stringify(view.logs).includes('self-launch-secret'))
    assert.ok(!JSON.stringify(view).includes('self-launch-secret'))
  } finally {
  }
})

test('a self-launched 3080 connection warns and skips sync when a foreign live dsh_web URL is present', async () => {
  const commands = []
  const ssh = (options) =>
    new FakeSsh({
      options,
      exec: async (command) => {
        commands.push(command)
        if (command.includes('dsh_web compat read')) return ok('URL:http://127.0.0.1:3080/?token=foreign-live\n')
        if (command.includes('?token=foreign-live')) return ok('303')
        return ok('')
      },
    })
  const t = await makeTestService({
    secrets: fakeSecretStore(),
    sshFactory: ssh,
    startWeb: async () => ({
      pid: 4242,
      port: 3080,
      token: 'self-launch-secret',
      url: 'http://127.0.0.1:3080/?token=self-launch-secret',
      logPath: '/tmp/web.log',
      startedAt: new Date().toISOString(),
      rawLine: '',
      profile: 'web',
      dshHome: '/home/ubuntu/.dsh',
    }),
  })
  try {
    const host = await createHost(t.service, { remotePort: 3080 })
    await t.service.connect(host.id, {})
    await waitFor(() => t.service.snapshot().hosts[0].status === 'connected', {
      label: 'foreign dsh_web skip connected',
    })
    const view = t.service.snapshot().hosts[0]
    assert.ok(commands.some((command) => command.includes('dsh_web compat read')))
    assert.ok(commands.every((command) => !command.includes('dsh_web compat write')))
    assert.ok(!JSON.stringify(view).includes('foreign-live'))
  } finally {
  }
})

test('stop cleanup only removes the compat URL when the marker pid and URL still match', async () => {
  let script = ''
  const ssh = new FakeSsh({
    exec: async (command) => {
      script = command
      return ok('STOPPED:4242\n')
    },
  })
  await ssh.connect()
  const result = await stopRemoteWeb(ssh, LAYOUT, { pid: 4242 })
  assert.equal(result.ok, true)
  assert.match(script, /COMPAT_MARKER='\/home\/ubuntu\/\.dsh\/remote-go\/dsh-web-compat\.json'/)
  assert.match(script, /COMPAT_URL='\/home\/ubuntu\/\.dsh\/run\/dsh-web\.url'/)
  assert.match(script, /cleanup_compat\(\) \{/)
  assert.match(script, /"pid":\\\(\[0-9\]\[0-9\]\*\\\)/)
  assert.match(script, /M_PID.*!= "\$PID"/)
  assert.match(script, /if \[ -n "\$\{M_URL:-\}" \] && \[ "\$CUR" = "\$M_URL" \]; then rm -f "\$COMPAT_URL"; fi/)
  assert.match(script, /drop_own_record\(\) \{\s+rm -f "\$RUN"\s+cleanup_compat/)
  assert.ok(script.indexOf('cleanup_compat') < script.indexOf('kill -TERM'))
})
