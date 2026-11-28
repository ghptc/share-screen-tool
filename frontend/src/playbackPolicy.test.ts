import { expect, it, vi } from 'vitest'
import { playbackPolicy, setPlaybackCeiling } from './playbackPolicy'
import type { MediaMetrics } from './mediaStats'

const quiet: MediaMetrics = { direction: 'outbound', layers: 1, limitation: 'none', fps: 1, captureFps: 1, encodeMs: 1 }
const active = { ...quiet, fps: 48, captureFps: 60, encodeMs: 3 }
const congested = { ...active, limitation: 'bandwidth' }
const loaded = { ...active, limitation: 'cpu', encodeMs: 45 }

it('leaves 60 FPS native through static text, missing stats and brief pressure', () => {
  const policy = playbackPolicy('smooth')
  for (const [i, stats] of [quiet, quiet, congested, quiet, loaded, active, quiet].entries())
    expect(policy(stats, (i + 1) * 5000)).toBeUndefined()
})

it('recovers gradually after sustained pressure and holds each change for a full monitoring window', () => {
  const policy = playbackPolicy('smooth')
  expect(policy(loaded, 5000)).toBeUndefined()
  expect(policy(loaded, 10000)).toBeUndefined()
  expect(policy(loaded, 15000)).toBe(48)
  for (let time = 20000; time < 60000; time += 5000) expect(policy(active, time)).toBeUndefined()
  expect(policy(active, 60000)).toBe(60)
  expect(policy(congested, 65000)).toBeUndefined()
  expect(policy(active, 70000)).toBeUndefined()
})

it.each([['smooth', 24], ['balanced', 20], ['high', 15]] as const)('bounds %s cadence during sustained overload', (profile, minimum) => {
  const policy = playbackPolicy(profile)
  const rates: number[] = []
  for (let time = 5000; time <= 120000; time += 5000) {
    const rate = policy(loaded, time)
    if (rate) rates.push(rate)
  }
  expect(rates.at(-1)).toBe(minimum)
  expect(rates).toEqual([...new Set(rates)].sort((a, b) => b - a))
})

it('preserves capture, bitrate, scale and codec when applying cadence', async () => {
  const track = { getSettings: () => ({ width: 2560, height: 1440 }) }
  const parameters = { encodings: [{ maxFramerate: 60, scaleResolutionDownBy: 1, maxBitrate: 8_000_000 }],
    codecs: [{ mimeType: 'video/H264' }] }
  const sender = { track, replaceTrack: vi.fn(), setParameters: vi.fn(), getParameters: () => parameters }
  await setPlaybackCeiling(sender as unknown as RTCRtpSender, 48)
  await setPlaybackCeiling(sender as unknown as RTCRtpSender, 48)
  expect(sender.setParameters).toHaveBeenCalledOnce()
  expect(parameters.encodings[0]).toEqual({ maxFramerate: 48, scaleResolutionDownBy: 1, maxBitrate: 8_000_000 })
  expect(parameters.codecs).toEqual([{ mimeType: 'video/H264' }])
  expect(sender.replaceTrack).not.toHaveBeenCalled()
})
