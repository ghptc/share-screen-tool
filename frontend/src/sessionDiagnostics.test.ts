import { afterEach, expect, it, vi } from 'vitest'
import { createSessionDiagnostics, responseCorrelation, samplePeer } from './sessionDiagnostics'

afterEach(() => vi.unstubAllGlobals())

it('batches bounded numeric events once and keeps the media path independent of an unavailable sink', async () => {
  let resolve!: (result: Response) => void
  const fetch = vi.fn(() => new Promise<Response>(done => { resolve = done }))
  vi.stubGlobal('fetch', fetch)
  const diagnostics = createSessionDiagnostics()
  for (let n = 0; n < 90; n++) diagnostics.record('mix', 'changed', { metrics: { volume: n, muted: 0 } })
  await diagnostics.flush('/telemetry', 'peer')
  expect(fetch).not.toHaveBeenCalled()

  diagnostics.identify(new Headers({ 'X-Session-Correlation': 'A'.repeat(26) }))
  const pending = diagnostics.flush('/telemetry', 'peer')
  await diagnostics.flush('/telemetry', 'peer')
  expect(fetch).toHaveBeenCalledOnce()
  const options = (fetch.mock.calls as unknown as [string, RequestInit][])[0][1]
  const { events } = JSON.parse(String(options.body))
  expect(events).toHaveLength(12)
  expect(events[0].metrics.volume).toBe(26)
  expect(options.headers).toMatchObject({ 'X-Diagnostic-Player': diagnostics.player, 'X-Whiterun-Peer': 'peer' })
  resolve(new Response(null, { status: 503 }))
  await pending

  const next = diagnostics.flush('/telemetry', 'peer')
  expect(fetch).toHaveBeenCalledTimes(2)
  const nextBatch = JSON.parse(String((fetch.mock.calls as unknown as [string, RequestInit][])[1][1].body))
  expect(nextBatch.events[0].metrics.volume).toBe(38)
  resolve(new Response(null, { status: 204 }))
  await next
})

it('uses only opaque server correlations', () => {
  expect(responseCorrelation(new Headers({
    'X-Diagnostic-Request': 'https://example.com/private',
    'X-Diagnostic-Media': 'not a media ID',
  }))).toEqual({ request: undefined, media: undefined })
})

it('measures RTP, decode and decoded-audio activity without serializing device strings or sample content', async () => {
  let time = 0
  const pc = { getStats: async () => {
    time += 10000
    return new Map([
      ['codec', { id: 'codec', mimeType: 'audio/opus' }],
      ['audio', { id: 'audio', timestamp: time, type: 'inbound-rtp', kind: 'audio', codecId: 'codec',
        packetsReceived: time / 20, totalSamplesReceived: time * 48, totalAudioEnergy: time / 1000,
        decoderImplementation: 'Opus private-driver-label', bytesReceived: time * 8 }],
    ])
  } }
  const sampler = samplePeer(pc as unknown as RTCPeerConnection, false, true, () => undefined)
  await sampler.read()
  const value = await sampler.read()
  expect(value?.metrics).toMatchObject({ packetsPerSecond: 50, samples: 480000, signalPresent: 1, codec: 5, implementation: 7 })
  expect(JSON.stringify(value?.metrics)).not.toContain('private-driver-label')
  sampler.stop()
  expect(await sampler.read()).toBeUndefined()
})
