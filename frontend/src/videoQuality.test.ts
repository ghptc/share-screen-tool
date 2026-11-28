import { expect, test, vi } from 'vitest'
import { applyVideoTarget, nativeTarget, resolutions } from './videoQuality'

test('native defaults and sender changes preserve original layers without upscaling', async () => {
  const layers = [{ scaleResolutionDownBy: 4 }, {scaleResolutionDownBy: 1}]
  const sender = { getParameters: () => ({encodings: layers}), setParameters: vi.fn().mockResolvedValue(undefined) }
  const dimensions = { width: 2560, height: 1440 }
  expect(nativeTarget).toEqual({height:0, fps:60})
  expect(resolutions(dimensions)).toEqual([1080,720])
  await applyVideoTarget(sender as unknown as RTCRtpSender,dimensions,{height:720,fps:30})
  expect(layers).toEqual([{scaleResolutionDownBy:8,maxFramerate:30},{scaleResolutionDownBy:2,maxFramerate:30}])
  await applyVideoTarget(sender as unknown as RTCRtpSender,dimensions,nativeTarget)
  expect(layers[1]).toEqual({scaleResolutionDownBy:1,maxFramerate:60})
  await expect(applyVideoTarget(sender as unknown as RTCRtpSender,{width:640,height:360},{height:720,fps:15})).rejects.toThrow()
})

test('switches the live content preference without replacing the track or changing bitrate', async () => {
  const track = { contentHint: '' }
  const encodings = [{ maxBitrate: 4400000, scaleResolutionDownBy: 1 }]
  const sender = { track, getParameters: () => ({ encodings }), setParameters: vi.fn().mockResolvedValue(undefined) }
  for (const content of ['detail', 'motion', ''] as const) {
    await applyVideoTarget(sender as unknown as RTCRtpSender, { width: 1920, height: 1080 }, { ...nativeTarget, content })
    expect(track.contentHint).toBe(content)
    expect(encodings[0]).toEqual({ maxBitrate: 4400000, scaleResolutionDownBy: 1, maxFramerate: 60 })
  }
})

test('a profile-only change leaves native sender layers and rate control alone', async () => {
  const sender = { track: { contentHint: '' }, getParameters: () => ({ encodings: [{ maxFramerate: 60 }] }),
    setParameters: vi.fn() }
  await applyVideoTarget(sender as unknown as RTCRtpSender, {}, { ...nativeTarget, content: 'motion' })
  expect(sender.track.contentHint).toBe('motion')
  expect(sender.setParameters).not.toHaveBeenCalled()
})
