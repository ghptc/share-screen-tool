// TestTwoBrowserMedia starts a TLS loopback origin and passes short-lived app
// sessions over stdin. Only aggregate playback measurements go to stdout.
import { chromium, firefox } from 'playwright'
import { readFileSync } from 'node:fs'

const { origin, ref, cookies, hosted, withAudio, browserTag, expiry, playback, legacy } = JSON.parse(readFileSync(0, 'utf8'))
const engine = process.env.E2E_BROWSER === 'firefox' ? firefox : chromium
const browsers = []
let stage = 'launch'

async function measure(page, i) {
  const deadline = Date.now() + 16000
  let last
  while (Date.now() < deadline) {
    const result = await page.evaluate(async ({ i, fullHD }) => {
      const video = document.querySelector('[aria-label="Remote screen"] video')
      if (!video?.videoWidth || (!fullHD && (video.videoWidth !== 320 || video.videoHeight !== 180))) {
        if (!fullHD) return { resolution: [video?.videoWidth, video?.videoHeight] }
        const peers = await Promise.all(window.testPeers.map(async pc => {
          const rows = [...(await pc.getStats()).values()]
          const sent = rows.find(s => s.type === 'outbound-rtp')
          const received = rows.find(s => s.type === 'inbound-rtp')
          return { state: pc.connectionState, encoded: sent?.framesEncoded, sent: sent?.packetsSent,
            bytes: received?.bytesReceived, decoded: received?.framesDecoded }
        }))
        return { resolution: [video?.videoWidth, video?.videoHeight], peers }
      }
      const pc = window.testPeers.find(
        (p) =>
          p.connectionState === 'connected' &&
          p
            .getTransceivers()
            .some((t) => t.currentDirection === 'recvonly' && t.receiver.track.kind === 'video'),
      )
      if (!pc) return
      const v = Array.from((await pc.getStats()).values()).find(
        (s) => s.type === 'inbound-rtp' && s.kind === 'video',
      )
      if (!(v?.framesDecoded >= 12) || !v.bytesReceived) return { decoded: v?.framesDecoded, bytes: v?.bytesReceived, width: video.videoWidth }
      const probe = document.createElement('canvas').getContext('2d')
      probe.drawImage(video, 0, 0, 1, 1)
      const [r, , b] = probe.getImageData(0, 0, 1, 1).data
      if (i ? r - b < 100 : b - r < 100) return { colors: [r, b], decoded: v.framesDecoded }
      return {
        frames: v.framesDecoded,
        bytes: v.bytesReceived,
        width: video.videoWidth,
        height: video.videoHeight,
      }
    }, { i, fullHD: playback === '1080' })
    if (result?.frames) return result
    last = result
    await new Promise((resolve) => setTimeout(resolve, 100))
  }
  throw Error('Remote playback timed out ' + JSON.stringify(last))
}

async function measurePlayback(page) {
  return page.evaluate(async (clockMarker) => {
    const video = document.querySelector('[aria-label="Remote screen"] video')
    const peers = window.testPeers.filter(pc => pc.connectionState === 'connected')
    async function snapshot() {
      const stats = (await Promise.all(peers.map(pc => pc.getStats()))).flatMap(report => Array.from(report.values()))
      const row = type => stats.find(stat => stat.type === type && stat.kind === 'video')
      const sent = row('outbound-rtp'), received = row('inbound-rtp')
      const source = stats.find(stat => stat.id === sent?.mediaSourceId)
      const codec = stats.find(stat => stat.id === sent?.codecId)
      const q = video.getVideoPlaybackQuality()
      return { time: performance.now(), captured: source?.frames, encoded: sent?.framesEncoded,
        sent: sent?.framesSent, received: received?.framesReceived, decoded: received?.framesDecoded,
        displayed: q.totalVideoFrames - q.droppedVideoFrames, drops: q.droppedVideoFrames,
        freezes: received?.freezeCount, encodeTime: sent?.totalEncodeTime, decodeTime: received?.totalDecodeTime,
        kb: received?.bytesReceived * 8 / 1000, codec: codec?.mimeType, encoder: sent?.encoderImplementation,
        encodedSize: [sent?.frameWidth, sent?.frameHeight], displayedSize: [video.videoWidth, video.videoHeight] }
    }
    const before = await snapshot()
    const gaps = [], latencies = [], markerLatencies = []
    const marker = document.createElement('canvas').getContext('2d', { willReadFrequently: true })
    let previous, callback
    const frame = (_, metadata) => {
      if (previous !== undefined) gaps.push(metadata.expectedDisplayTime - previous)
      previous = metadata.expectedDisplayTime
      if (clockMarker && video.videoWidth === 320 && video.videoHeight === 180) {
        marker.drawImage(video, 0, 164, 128, 16, 0, 0, 128, 16)
        const pixels = marker.getImageData(0, 8, 128, 1).data
        let stamp = 0
        for (let bit = 0; bit < 16; bit++) if (pixels[(bit * 8 + 4) * 4] > 128) stamp |= 1 << bit
        const elapsed = (Math.round(performance.timeOrigin + metadata.expectedDisplayTime) - stamp) & 0xffff
        if (elapsed < 10000) markerLatencies.push(elapsed)
      }
      if (metadata.captureTime !== undefined) latencies.push(metadata.expectedDisplayTime - metadata.captureTime)
      callback = video.requestVideoFrameCallback(frame)
    }
    callback = video.requestVideoFrameCallback?.(frame)
    await new Promise(resolve => setTimeout(resolve, 12000))
    if (callback !== undefined) video.cancelVideoFrameCallback(callback)
    const after = await snapshot()
    const delta = name => before[name] === undefined || after[name] === undefined ? undefined : after[name] - before[name]
    const seconds = (after.time - before.time) / 1000
    const p95 = values => [...values].sort((a, b) => a - b)[Math.floor(.95 * (values.length - 1))]
    return {
      fps: Object.fromEntries(['captured', 'encoded', 'sent', 'received', 'decoded', 'displayed'].flatMap(name =>
        delta(name) === undefined ? [] : [[name, Math.round(delta(name) / seconds * 100) / 100]])),
      encodeMs: 1000 * delta('encodeTime') / delta('encoded'),
      decodeMs: 1000 * delta('decodeTime') / delta('decoded'),
      kbps: delta('kb') / seconds, drops: delta('drops'), freezes: delta('freezes'),
      p95VideoGapMs: p95(gaps), estimatedCaptureToDisplayMs: p95(latencies), markerToDisplayMs: p95(markerLatencies), markerSamples: markerLatencies.length,
      codec: after.codec, encoder: after.encoder, encodedSize: after.encodedSize, displayedSize: after.displayedSize,
    }
  }, playback === '320')
}

async function measureAudio(page, listener) {
  const player = page.locator('audio')
  await player.waitFor({ state: 'attached', timeout: 25000 })
  // Resume the analyser using a real user gesture on the existing audio menu.
  await page.evaluate(() => {
    const ctx = new AudioContext()
    document.addEventListener(
      'click',
      () => {
        void ctx.resume()
      },
      { once: true },
    )
    const splitter = ctx.createChannelSplitter(2)
    const source = ctx.createMediaStreamSource(document.querySelector('audio').srcObject)
    source.connect(splitter)
    const analysers = [0, 1].map((channel) => {
      const a = ctx.createAnalyser()
      a.fftSize = 2048
      splitter.connect(a, channel)
      return a
    })
    window.testAudio = { ctx, analysers, source, splitter }
  })
  await page.getByRole('button', { name: 'Audio', exact: true }).click()
  const enable = page.getByRole('button', { name: 'Enable audio', exact: true })
  if (await enable.isVisible()) await enable.click()
  let last
  let first
  for (let i = 0; i < 60; i++) {
    last = await page.evaluate(async (listener) => {
      const { ctx, analysers } = window.testAudio
      const levels = analysers.map((a) => {
        const data = new Float32Array(a.frequencyBinCount)
        a.getFloatFrequencyData(data)
        return (listener === 0 ? [1000, 2000, 750, 1500] : [750, 1500, 1000, 2000]).map((hz) => {
          const bin = Math.round((hz * a.fftSize) / ctx.sampleRate)
          return Math.round(Math.max(-160, ...data.slice(bin - 1, bin + 2)))
        })
      })
      const pc = window.testPeers.find(
        (p) => p.connectionState === 'connected' && p.getReceivers().some((r) => r.track.kind === 'audio'),
      )
      if (!pc)
        return {
          levels,
          failures: window.testActions.slice(-4),
          peers: window.testPeers.map((p) => p.connectionState),
        }
      const stats = await pc.getStats()
      const audio = Array.from(stats.values()).find(
        (s) => s.type === 'inbound-rtp' && (s.kind === 'audio' || s.mediaType === 'audio'),
      )
      const stream = document.querySelector('audio')
      return {
        levels,
        packets: audio?.packetsReceived,
        bytes: audio?.bytesReceived,
        lost: audio?.packetsLost,
        concealed: audio?.concealedSamples,
        codec: stats.get(audio?.codecId)?.mimeType,
        playing: !stream.paused && stream.currentTime > 0,
      }
    }, listener)
    const [[l, r, ownL, ownR], [l2, r2, ownL2, ownR2]] = last.levels
    if (
      last.playing &&
      last.packets >= 20 &&
      last.bytes > 0 &&
      last.codec?.toLowerCase() === 'audio/opus' &&
      l > -70 &&
      r2 > -70 &&
      Math.min(l, r2) - Math.max(ownL, ownR, ownL2, ownR2) >= 40 &&
      l - r >= 12 &&
      r2 - l2 >= 12
    ) {
      first ??= { time: Date.now(), packets: last.packets, lost: last.lost, concealed: last.concealed }
      const durationMs = Date.now() - first.time
      if (durationMs >= 2000 && last.packets - first.packets >= 80) {
        await page.evaluate(() => window.testAudio.ctx.close())
        return {
          ...last,
          durationMs,
          intervalPackets: last.packets - first.packets,
          intervalLost: last.lost == null ? null : last.lost - first.lost,
          intervalConcealed: last.concealed == null ? null : last.concealed - first.concealed,
        }
      }
    }
    await page.waitForTimeout(150)
  }
  throw Error('audio measurement ' + JSON.stringify(last))
}

try {
  const pages = await Promise.all(
    cookies.map(async (value, i) => {
      const browser = await engine.launch({
        headless: true,
        chromiumSandbox: true,
        ...(playback && engine.name() === 'chromium' && { args: ['--disable-background-timer-throttling', '--disable-renderer-backgrounding'] }),
        ...(withAudio && {
          ignoreDefaultArgs: ['--mute-audio'],
          env: { ...process.env, PULSE_PROP: 'whiterun.test=' + browserTag + '-' + i },
        }),
      })
      browsers.push(browser)
      const ctx = await browser.newContext({ ignoreHTTPSErrors: true })
      await ctx.addCookies([
        { name: '__Host-wl-session', value, url: origin, secure: true, httpOnly: true, sameSite: 'Strict' },
      ])
      await ctx.addInitScript(
        ({ i, hosted, withAudio, fullHD, clockMarker }) => {
          localStorage.setItem('whiterun.gameAudio.enabled', withAudio ? 'on' : 'off')
          window.captureCount = 0
          window.testPeers = []
          const Peer = window.RTCPeerConnection
          window.RTCPeerConnection = class extends Peer {
            constructor(config) {
              super(hosted ? config : { iceServers: [] })
              window.testPeers.push(this)
            }
            addTransceiver(track, options) {
              const t = super.addTransceiver(track, {
                ...options,
                sendEncodings: [fullHD ? { maxFramerate: 60 } : { maxBitrate: 160000, maxFramerate: 10 }],
              })
              t.setCodecPreferences(
                RTCRtpSender.getCapabilities('video').codecs.filter(
                  (c) => c.mimeType.toLowerCase() === 'video/vp8',
                ),
              )
              return t
            }
          }
          navigator.mediaDevices.getDisplayMedia = async (constraints) => {
            if (constraints.audio !== false || constraints.video.frameRate.ideal !== 60)
              throw Error('Unexpected capture constraints')
            window.captureCount++
            const canvas = document.createElement('canvas')
            canvas.width = fullHD ? 1920 : 320
            canvas.height = fullHD ? 1080 : 180
            const ctx = canvas.getContext('2d')
            const background = document.createElement('canvas')
            background.width = canvas.width
            background.height = canvas.height
            const bg = background.getContext('2d')
            bg.fillStyle = i ? '#2020ec' : '#ec2020'
            bg.fillRect(0, 0, canvas.width, canvas.height)
            if (fullHD) {
              bg.fillStyle = 'white'
              bg.font = '22px monospace'
              for (let line = 0; line < 36; line++)
                bg.fillText('Screen Share text and moving content 0123456789 '.repeat(3), 28, 220 + line * 23)
            }
            let frame = 0
            const paint = () => {
              ctx.drawImage(background, 0, 0)
              ctx.fillStyle = 'white'
              ctx.fillRect(frame++ % (fullHD ? 1850 : 200), 12, fullHD ? 64 : 8, fullHD ? 128 : 8)
              if (clockMarker) {
                const stamp = Date.now() & 0xffff
                for (let bit = 0; bit < 16; bit++) {
                  ctx.fillStyle = stamp & (1 << bit) ? '#fff' : '#000'
                  ctx.fillRect(bit * 8, 164, 8, 16)
                }
              }
            }
            paint()
            setInterval(paint, fullHD ? 16 : 100)
            window.testCapture = canvas.captureStream(fullHD ? 60 : 10)
            return window.testCapture
          }
        },
        { i, hosted, withAudio, fullHD: playback === '1080', clockMarker: playback === '320' },
      )
      const page = await ctx.newPage()
      await page.addInitScript(() => {
        window.testActions = []
        const fn = window.fetch
        window.fetch = async (...args) => {
          const res = await fn(...args)
          if (typeof args[0] === 'string' && res.status >= 400) {
            const op = args[0].split('/').pop()
            window.testActions.push([op, res.status])
          }
          return res
        }
      })
      if (expiry) await page.clock.install()
      await page.goto(origin + '/r/' + ref)
      await page.getByRole('button', { name: 'Share my screen' }).waitFor({ timeout: 10000 })
      if (await page.evaluate(() => window.captureCount !== 0)) throw Error('Capture before consent')
      return page
    }),
  )
  stage = 'publish'
  await Promise.all(pages.map((p) => p.getByRole('button', { name: 'Share my screen' }).click()))
  stage = 'remote playback'
  const results = await Promise.all(pages.map(measure))
  let pacing
  if (playback) {
    stage = 'loopback pacing'
    pacing = await Promise.all(pages.map(measurePlayback))
    console.log('Pacing ' + JSON.stringify(pacing))
    if (playback === '320' && !pacing.every(result => result.fps.displayed >= 7 && result.p95VideoGapMs <= 350 &&
      result.markerSamples >= 50 && result.markerToDisplayMs <= 1200 && (result.freezes ?? 0) <= 2))
      throw Error('Loopback pacing or latency exceeded fixture limits')
  }
  if (!withAudio && !expiry) {
    stage = 'live publishing quality'
    const page = pages[0]
    await page.getByRole('button', { name: 'Quality', exact: true }).click()
    if (legacy) {
      const fps = page.getByLabel('Publish FPS')
      if (await fps.inputValue() !== '60' || await page.getByLabel('Publish resolution').inputValue() !== '0')
        throw Error('Native quality default changed')
    } else {
      const profile = page.getByLabel('Playback quality')
      if (await profile.inputValue() !== 'smooth') throw Error('Smooth is not the default')
      const before = await page.evaluate(() => window.testPeers.length)
      await profile.selectOption('high')
      await page.waitForFunction(() => {
        const track = window.testCapture.getVideoTracks()[0]
        return !('contentHint' in track) || track.contentHint === 'detail'
      })
      await profile.selectOption('smooth')
      await page.waitForFunction(() => {
        const track = window.testCapture.getVideoTracks()[0]
        return !('contentHint' in track) || track.contentHint === ''
      })
      if (await page.evaluate(() => window.testPeers.length) !== before) throw Error('Quality reopened a peer')
    }
    if (await page.evaluate(() => window.captureCount !== 1)) throw Error('Quality reopened capture')
    await page.getByRole('button', { name: 'Quality', exact: true }).click()
  }
  let audio
  if (withAudio) {
    stage = 'hosted Opus reception'
    audio = await Promise.all(pages.map(measureAudio))
    if ((await pages[0].locator('audio').count()) !== 1 || (await pages[1].locator('audio').count()) !== 1)
      throw Error('Unexpected remote renderer count')
    console.log('audio-received')
    stage = 'revoke audio while screen remains active'
    await pages[0].getByRole('checkbox', { name: 'Share audio' }).uncheck()
    await pages[1].locator('audio').waitFor({ state: 'detached', timeout: 10000 })
    await pages[1].getByRole('article', { name: 'Remote screen' }).waitFor()
    stage = 'reauthorize stereo audio'
    await pages[0].getByRole('checkbox', { name: 'Share audio' }).check()
    await measureAudio(pages[1], 1)
    console.log('audio-received')
  }
  if (expiry) {
    stage = 'fixed video deadline'
    const unexpected = []
    for (const page of pages)
      page.on('request', (request) => {
        const path = new URL(request.url()).pathname
        if (path.endsWith('/join') || path.includes('/auth/') || path.endsWith('/renew'))
          unexpected.push(true)
      })
    // Advance the browser timers while both screens are actually being decoded.
    await Promise.all(pages.map((p) => p.clock.fastForward(36_000_000)))
    console.log('expire-video-grants')
    for (const page of pages) {
      await page.getByRole('heading', { name: 'Session expired' }).waitFor()
      if (
        !(await page.evaluate(
          () =>
            window.testCapture.getTracks().every((t) => t.readyState === 'ended') &&
            window.testPeers.every((p) => p.connectionState === 'closed') &&
            !document.querySelector('video'),
        ))
      )
        throw Error('Expired media remained live')
      await page.reload()
      await page.getByRole('heading', { name: 'Session expired' }).waitFor()
      await page.clock.fastForward(30_000)
    }
    if (unexpected.length) throw Error('Expired tab attempted authorization')
    stage = 'manual re-entry'
    const context = pages[1].context()
    await pages[1].close()
    const fresh = await context.newPage()
    const joinStatuses = []
    let callbacks = 0
    fresh.on('response', (response) => {
      const path = new URL(response.url()).pathname
      if (path.endsWith('/join')) joinStatuses.push(response.status())
      if (path.endsWith('/discord/callback') && response.status() === 303) callbacks++
    })
    await fresh.goto(origin + '/r/' + ref)
    await fresh.getByRole('button', { name: 'Share my screen' }).waitFor({ timeout: 15000 })
    if (callbacks !== 1 || joinStatuses.join(',') !== '401,200') throw Error('Fresh OAuth admission failed')
    if (await fresh.evaluate(() => window.captureCount !== 0)) throw Error('Re-entry started capture')
    console.log(
      JSON.stringify({ browser: engine.name(), received: results, expiredTabs: 2, automaticAuthRequests: 0, freshOAuth: true }),
    )
  } else {
    stage = 'stop'
    await pages[1].getByRole('button', { name: 'Stop sharing' }).click()
    await pages[0]
      .getByRole('article', { name: 'Remote screen' })
      .waitFor({ state: 'detached', timeout: 10000 })
    if (await pages[1].evaluate(() => window.testCapture.getTracks().some((t) => t.readyState !== 'ended')))
      throw Error('Capture remained live')
    stage = 'voice departure'
    // The Go driver delivers the event over the fixture's private voice authority.
    console.log('switch-publisher-channel')
    await pages[0].getByRole('heading', { name: 'Player unavailable' }).waitFor({ timeout: 12000 })
    await pages[1].getByRole('heading', { name: 'No active screens' }).waitFor({ timeout: 10000 })
    if (await pages[0].evaluate(() => window.testCapture.getTracks().some((t) => t.readyState !== 'ended')))
      throw Error('Revoked capture remained live')
    if (withAudio) await pages[1].locator('audio').waitFor({ state: 'detached', timeout: 6000 })
    console.log(
      JSON.stringify({
        audio,
        audioToggle: withAudio,
        browser: engine.name(),
        received: results,
        pacing,
        explicitStop: true,
        voiceDeparture: true,
      }),
    )
  }
} catch (error) {
  console.log(
    'Failure during ' + stage + (['launch', 'remote playback'].includes(stage) ? ' ' + String(error.message).split('\n')[0] : '') +
      (String(error.message).startsWith('audio measurement ') ? ' ' + error.message : ''),
  )
  process.exitCode = 1
} finally {
  await Promise.all(browsers.map((b) => b.close()))
}
