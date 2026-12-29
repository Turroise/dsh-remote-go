import test from 'node:test'
import assert from 'node:assert/strict'
import { attachModeOf, attachTokenFromUrl, sanitizeHostEntry } from '../../dist/src/settings.js'
import { buildStartCommand } from '../../dist/src/remote-web/start.js'
import { FakeSsh, FakeTunnel, createHost, fakeSecretStore, makeTestService, waitFor } from '../helpers/fake-remote.ts'

test('attach settings sanitize tokens away from host configs and validate mappings', () => {
  const host = sanitizeHostEntry({
    address: 'example.com',
    remotePort: '3080',
    portMappings: [{ remotePort: 3080, localPort: 18080 }, { remotePort: '5432' }],
    attach: { mode: 'url', url: 'http://127.0.0.1:3080/?token=secret-token&x=1' },
  })
  assert.equal(host.remotePort, 3080)
  assert.deepEqual(host.portMappings, [
    { remotePort: 3080, localPort: 18080 },
    { remotePort: 5432, localPort: 0 },
  ])
  assert.equal(host.attach.mode, 'url')
  assert.equal(host.attach.url, 'http://127.0.0.1:3080/?x=1')
  assert.ok(!JSON.stringify(host).includes('secret-token'))
  assert.equal(attachModeOf(host), 'url')
  assert.equal(attachModeOf(null), 'launch')
  assert.equal(attachTokenFromUrl('http://127.0.0.1:3080/?token=abc'), 'abc')
  assert.equal(attachTokenFromUrl('not a url'), null)
  assert.throws(() => sanitizeHostEntry({ address: 'example.com', attach: { mode: 'url' } }), /attach url is required/)
  assert.throws(
    () => sanitizeHostEntry({ address: 'example.com', attach: { mode: 'log', logPath: 'relative.log' } }),
    /attach log path/,
  )
  assert.throws(
    () => sanitizeHostEntry({ address: 'example.com', portMappings: [{ remotePort: 0 }] }),
    /port mapping is invalid/,
  )
  assert.deepEqual(sanitizeHostEntry({ address: 'example.com' }).portMappings, [])
  assert.equal(sanitizeHostEntry({ address: 'example.com' }).attach.mode, 'launch')
})

test('launch command passes the configured remote port and defaults to 0', () => {
  const plan = {
    profile: 'web',
    level: 'npx',
    reason: { zh: '', en: '' },
    start: { targetVersion: '0.4.0-rc.1', npxPath: '/bin/npx', nodeBinDir: '/node/bin', env: {} },
  }
  const layout = { dshHome: '/home/ubuntu/.dsh', logFile: '/home/ubuntu/.dsh/remote-go/web.log' }
  assert.match(buildStartCommand(plan, layout, { profile: 'web', remotePort: 3080 }), /--port 3080/)
  assert.match(buildStartCommand(plan, layout, { profile: 'web', remotePort: 0 }), /--port 0/)
  assert.match(buildStartCommand(plan, layout, { profile: 'web', remotePort: 99999 }), /--port 0/)
})

test('url attach reuses the existing web, stores the token only in secrets and maps ports', async () => {
  const secrets = fakeSecretStore()
  const tunnels = []
  const t = await makeTestService({
    secrets,
    tunnelFactory: async (options) => {
      const tunnel = new FakeTunnel(
        Number(options.listenPort) > 0 ? Number(options.listenPort) : 50000 + tunnels.length,
      )
      tunnels.push({ tunnel, options })
      return tunnel
    },
  })
  try {
    const host = await createHost(t.service, {
      attach: { mode: 'url', url: 'http://127.0.0.1:3080/?token=attach-secret' },
      portMappings: [
        { remotePort: 3080, localPort: 18080 },
        { remotePort: 5432, localPort: 0 },
      ],
    })
    assert.equal(host.attachMode, 'url')
    assert.equal(host.attachUrl, 'http://127.0.0.1:3080/')
    assert.equal(host.attachTokenSaved, true)
    assert.ok(!JSON.stringify(t.store.getHost(host.id)).includes('attach-secret'))
    assert.equal(secrets.store.get('attach-token-' + host.id), 'attach-secret')

    await t.service.connect(host.id, {})
    await waitFor(() => t.service.snapshot().hosts[0].status === 'connected', { label: 'attached url connected' })
    const view = t.service.snapshot().hosts[0]
    assert.equal(view.remote.port, 3080)
    assert.equal(view.remote.pid, null)
    assert.equal(view.remote.localPort, 50000)
    assert.equal(tunnels.length, 3)
    assert.equal(tunnels[0].options.remotePort, 3080)
    assert.equal(tunnels[1].options.remotePort, 3080)
    assert.equal(tunnels[1].options.listenHost, '127.0.0.1')
    assert.equal(tunnels[1].options.listenPort, 18080)
    assert.equal(tunnels[2].options.remotePort, 5432)
    assert.equal(tunnels[2].options.listenPort, 0)
    assert.equal(view.portMaps.length, 2)
    assert.deepEqual(
      view.portMaps.map((item) => [item.remotePort, item.localPort]),
      [
        [3080, 18080],
        [5432, 50002],
      ],
    )
    assert.ok(view.portMaps.every((item) => item.url.startsWith('http://127.0.0.1:')))
    assert.ok(!JSON.stringify(view).includes('attach-secret'))

    await t.service.disconnect(host.id, {})
    assert.equal(t.service.snapshot().hosts[0].status, 'disconnected')
    assert.deepEqual(t.service.snapshot().hosts[0].portMaps, [])
    assert.ok(tunnels.every(({ tunnel }) => tunnel.closed === true))

    const countBefore = tunnels.length
    await t.service.connect(host.id, {})
    await waitFor(() => t.service.snapshot().hosts[0].status === 'connected', { label: 'attached url reconnected' })
    assert.equal(tunnels.length, countBefore + 3)
    assert.equal(t.service.snapshot().hosts[0].portMaps.length, 2)
  } finally {
    // Test temp directories are removed by the helper's process exit hook.
  }
})

test('log attach reads the latest dsh web line from the remote log without launching anything', async () => {
  const tunnels = []
  const commandsSeen = []
  let stopped = 0
  const ssh = (options) =>
    new FakeSsh({
      options,
      exec: async (command) => {
        commandsSeen.push(command)
        return {
          code: 0,
          signal: null,
          stdout: 'dsh web: http://127.0.0.1:41234/?token=log-secret\n',
          stderr: '',
          timedOut: false,
        }
      },
    })
  const started = []
  const t = await makeTestService({
    secrets: fakeSecretStore(),
    sshFactory: ssh,
    tunnelFactory: async (options) => {
      const tunnel = new FakeTunnel(
        Number(options.listenPort) > 0 ? Number(options.listenPort) : 51000 + tunnels.length,
      )
      tunnels.push({ tunnel, options })
      return tunnel
    },
    stopWeb: async () => {
      stopped += 1
      return { ok: true, output: 'STOPPED' }
    },
    startWeb: async (...args) => {
      started.push(args)
      throw new Error('log attach must not launch a remote web')
    },
  })
  try {
    const host = await createHost(t.service, {
      attach: { mode: 'log', logPath: '~/.dsh/run/dsh-web.log' },
      portMappings: [{ remotePort: 41234, localPort: 0 }],
    })
    await t.service.connect(host.id, {})
    await waitFor(() => t.service.snapshot().hosts[0].status === 'connected', { label: 'attached log connected' })
    assert.ok(commandsSeen.some((command) => command.includes("grep 'dsh web:'")))
    assert.ok(commandsSeen.some((command) => command.includes('/home/ubuntu/.dsh/run/dsh-web.log')))
    assert.ok(commandsSeen.some((command) => command.includes('dsh-web.url')))
    assert.equal(started.length, 0)
    assert.equal(stopped, 0)
    assert.ok(commandsSeen.every((command) => !/kill -|tmux /.test(command)))
    const view = t.service.snapshot().hosts[0]
    assert.equal(view.remote.port, 41234)
    assert.equal(view.portMaps.length, 1)
    assert.equal(view.portMaps[0].localPort, 51001)
    assert.ok(!JSON.stringify(view).includes('log-secret'))
  } finally {
    // Test temp directories are removed by the helper's process exit hook.
  }
})

test('log attach reads the dsh_web URL file and prefers a live token over a stale log entry', async () => {
  const tunnels = []
  let started = 0
  let stopped = 0
  const commandsSeen = []
  const ssh = (options) =>
    new FakeSsh({
      options,
      exec: async (command) => {
        commandsSeen.push(command)
        if (command.includes('remote-go: attach log read')) {
          return {
            code: 0,
            signal: null,
            stdout:
              'FILE:dsh web: http://127.0.0.1:3080/?token=stale-log-token\n' +
              'URLFILE:http://127.0.0.1:3080/?token=fresh-url-file-token\n',
            stderr: '',
            timedOut: false,
          }
        }
        if (command.includes('?token=stale-log-token')) {
          return { code: 0, signal: null, stdout: '401', stderr: '', timedOut: false }
        }
        if (command.includes('?token=fresh-url-file-token')) {
          return { code: 0, signal: null, stdout: '303', stderr: '', timedOut: false }
        }
        return { code: 0, signal: null, stdout: '', stderr: '', timedOut: false }
      },
    })
  const t = await makeTestService({
    secrets: fakeSecretStore(),
    sshFactory: ssh,
    tunnelFactory: async (options) => {
      const tunnel = new FakeTunnel(
        Number(options.listenPort) > 0 ? Number(options.listenPort) : 53000 + tunnels.length,
      )
      tunnels.push(tunnel)
      return tunnel
    },
    startWeb: async () => {
      started += 1
      throw new Error('dsh_web attach must not launch a remote web')
    },
    stopWeb: async () => {
      stopped += 1
      return { ok: true, output: 'STOPPED' }
    },
  })
  try {
    const host = await createHost(t.service, {
      attach: { mode: 'log', logPath: '~/.dsh/run/dsh-web.log' },
    })
    await t.service.connect(host.id, {})
    await waitFor(() => t.service.snapshot().hosts[0].status === 'connected', {
      label: 'attached dsh_web log connected',
    })
    const view = t.service.snapshot().hosts[0]
    assert.equal(view.remote.port, 3080)
    assert.equal(view.attachMode, 'log')
    assert.equal(started, 0)
    assert.equal(stopped, 0)
    assert.ok(commandsSeen.some((command) => command.includes('URLFILE') || command.includes('dsh-web.url')))
    assert.ok(commandsSeen.some((command) => command.includes('?token=fresh-url-file-token')))
    assert.ok(!JSON.stringify(view).includes('fresh-url-file-token'))
    assert.ok(!JSON.stringify(view).includes('stale-log-token'))
  } finally {
  }
})

test('log attach reads a direct ~/.dsh/run/dsh-web.url path and validates its token', async () => {
  const commandsSeen = []
  const ssh = (options) =>
    new FakeSsh({
      options,
      exec: async (command) => {
        commandsSeen.push(command)
        if (command.includes('remote-go: attach log read')) {
          return {
            code: 0,
            signal: null,
            stdout: 'RAW:http://127.0.0.1:3080/?token=url-file-token\n',
            stderr: '',
            timedOut: false,
          }
        }
        if (command.includes('?token=url-file-token')) {
          return { code: 0, signal: null, stdout: '303', stderr: '', timedOut: false }
        }
        return { code: 0, signal: null, stdout: '', stderr: '', timedOut: false }
      },
    })
  let started = 0
  const t = await makeTestService({
    secrets: fakeSecretStore(),
    sshFactory: ssh,
    startWeb: async () => {
      started += 1
      throw new Error('dsh_web url attach must not launch a remote web')
    },
  })
  try {
    const host = await createHost(t.service, {
      attach: { mode: 'log', logPath: '~/.dsh/run/dsh-web.url' },
    })
    await t.service.connect(host.id, {})
    await waitFor(() => t.service.snapshot().hosts[0].status === 'connected', {
      label: 'attached dsh_web url file connected',
    })
    const view = t.service.snapshot().hosts[0]
    assert.equal(view.remote.port, 3080)
    assert.equal(started, 0)
    assert.ok(commandsSeen.some((command) => command.includes('/home/ubuntu/.dsh/run/dsh-web.url')))
    assert.ok(!JSON.stringify(view).includes('url-file-token'))
  } finally {
  }
})

test('an expired attach token rejected by the HTTP probe is an actionable attach-failed error and never stops the remote', async () => {
  const commandsSeen = []
  let started = 0
  let stopped = 0
  const ssh = (options) =>
    new FakeSsh({
      options,
      exec: async (command) => {
        commandsSeen.push(command)
        if (command.includes('?token=expired-secret')) {
          return { code: 0, signal: null, stdout: '401', stderr: '', timedOut: false }
        }
        return { code: 0, signal: null, stdout: '', stderr: '', timedOut: false }
      },
    })
  const t = await makeTestService({
    secrets: fakeSecretStore(),
    sshFactory: ssh,
    tunnelFactory: async () => {
      throw new Error('an expired token must fail before opening a tunnel')
    },
    startWeb: async () => {
      started += 1
      throw new Error('attach must not launch')
    },
    stopWeb: async () => {
      stopped += 1
      return { ok: true, output: 'STOPPED' }
    },
  })
  try {
    const host = await createHost(t.service, {
      attach: { mode: 'url', url: 'http://127.0.0.1:3080/?token=expired-secret' },
    })
    await t.service.connect(host.id, {})
    await waitFor(() => t.service.snapshot().hosts[0].status === 'error', { label: 'expired token attach error' })
    const view = t.service.snapshot().hosts[0]
    assert.equal(view.error.code, 'attach-failed')
    assert.match(view.error.detail.en, /rejected the attach launch token \(HTTP 401\)/)
    assert.match(view.error.detail.en, /stale|token/i)
    assert.match(view.error.technical, /reason=token-rejected status=401 source=url port=3080/)
    assert.ok(!JSON.stringify(view).includes('expired-secret'))
    assert.equal(started, 0)
    assert.equal(stopped, 0)
    assert.ok(commandsSeen.every((command) => !/kill -|tmux /.test(command)))
  } finally {
  }
})

test('an expired attach token rejected during the tunnel exchange is also described as an expired token', async () => {
  const tunnels = []
  let started = 0
  let stopped = 0
  const t = await makeTestService({
    secrets: fakeSecretStore(),
    tunnelFactory: async (options) => {
      const tunnel = new FakeTunnel(
        Number(options.listenPort) > 0 ? Number(options.listenPort) : 54000 + tunnels.length,
      )
      tunnels.push(tunnel)
      return tunnel
    },
    startWeb: async () => {
      started += 1
      throw new Error('attach must not launch')
    },
    stopWeb: async () => {
      stopped += 1
      return { ok: true, output: 'STOPPED' }
    },
    exchange: async () => ({ ok: false, firstStatus: 401, status: 401, title: null }),
  })
  try {
    const host = await createHost(t.service, {
      attach: { mode: 'url', url: 'http://127.0.0.1:3080/?token=exchange-expired-secret' },
    })
    await t.service.connect(host.id, {})
    await waitFor(() => t.service.snapshot().hosts[0].status === 'error', { label: 'exchange token error' })
    const view = t.service.snapshot().hosts[0]
    assert.equal(view.error.code, 'attach-failed')
    assert.match(view.error.detail.en, /rejected the attach launch token \(HTTP 401\)/)
    assert.match(view.error.technical, /reason=token-rejected status=401 source=url port=3080/)
    assert.ok(!JSON.stringify(view).includes('exchange-expired-secret'))
    assert.equal(started, 0)
    assert.equal(stopped, 0)
    assert.ok(tunnels.length >= 1)
    assert.ok(tunnels.every((tunnel) => tunnel.closed === true))
  } finally {
  }
})

test('a bind failure reports port-map-failed with both ports, closes opened listeners and clears maps', async () => {
  const tunnels = []
  const t = await makeTestService({
    secrets: fakeSecretStore(),
    tunnelFactory: async (options) => {
      const listenPort = Number(options.listenPort)
      if (listenPort === 18081) throw new Error('listen EADDRINUSE 127.0.0.1:18081')
      const tunnel = new FakeTunnel(listenPort > 0 ? listenPort : 52000 + tunnels.length)
      tunnels.push(tunnel)
      return tunnel
    },
  })
  try {
    const host = await createHost(t.service, {
      attach: { mode: 'url', url: 'http://127.0.0.1:3080/?token=bind-secret' },
      portMappings: [{ remotePort: 3000, localPort: 18081 }],
    })
    await t.service.connect(host.id, {})
    await waitFor(() => t.service.snapshot().hosts[0].status === 'error', { label: 'port map failure' })
    const view = t.service.snapshot().hosts[0]
    assert.equal(view.error.code, 'port-map-failed')
    assert.match(view.error.detail.en, /3000/)
    assert.match(view.error.detail.en, /18081/)
    assert.match(view.error.technical, /EADDRINUSE/)
    assert.deepEqual(view.portMaps, [])
    assert.ok(tunnels.length >= 1)
    assert.ok(tunnels.every((tunnel) => tunnel.closed === true))
    assert.ok(!JSON.stringify(view).includes('bind-secret'))
  } finally {
    // Test temp directories are removed by the helper's process exit hook.
  }
})

test('a configured launch remotePort is handed to startWeb', async () => {
  let seenRemotePort = null
  const t = await makeTestService({
    startWeb: async (_ssh, options) => {
      seenRemotePort = options.remotePort
      return {
        pid: 4242,
        port: 3080,
        token: 'tok_test_123',
        url: 'http://127.0.0.1:3080/?token=tok_test_123',
        logPath: '/tmp/web.log',
        startedAt: new Date().toISOString(),
        rawLine: '',
        profile: 'web',
        dshHome: '/home/ubuntu/.dsh',
      }
    },
    tunnelFactory: async () => new FakeTunnel(45123),
  })
  try {
    const host = await createHost(t.service, { remotePort: 3080 })
    await t.service.connect(host.id, {})
    await waitFor(() => t.service.snapshot().hosts[0].status === 'connected', { label: 'configured port connected' })
    assert.equal(seenRemotePort, 3080)
    assert.equal(t.service.snapshot().hosts[0].remote.port, 3080)
    assert.equal(t.service.snapshot().hosts[0].remotePort, 3080)
  } finally {
    // Test temp directories are removed by the helper's process exit hook.
  }
})
