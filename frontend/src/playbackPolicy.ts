import type { MediaMetrics } from './mediaStats'

export type QualityProfile = 'smooth' | 'balanced' | 'high'
export const profileKey = 'screenShare.quality'
export function isQualityProfile(value: unknown): value is QualityProfile {
  return value === 'smooth' || value === 'balanced' || value === 'high'
}

const profiles = {
  smooth: { ceilings: [60, 48, 30, 24], pressureSamples: 3 },
  balanced: { ceilings: [60, 50, 40, 30, 20], pressureSamples: 4 },
  high: { ceilings: [60, 40, 30, 20, 15], pressureSamples: 3 },
}
export const qualityHint = (profile: QualityProfile) => profile === 'high' ? 'detail' : ''

// A single adaptation owner. Browser congestion control handles short bursts.
// We only change the ceiling after sustained pressure and probe recovery slowly.
export function playbackPolicy(profile: QualityProfile, now = 0) {
  let level = 0
  let pressure = 0
  let healthy = 0
  let lastChange = now
  return (metrics: MediaMetrics, time: number) => {
    const { ceilings: ladder, pressureSamples } = profiles[profile]
    const fps = ladder[level]
    const busy = metrics.limitation === 'cpu' || metrics.limitation === 'bandwidth' ||
      (metrics.encodeMs ?? 0) > 900 / fps
    const headroom = (metrics.captureFps ?? 0) >= fps * .85 && (metrics.fps ?? 0) >= fps * .8 &&
      metrics.encodeMs !== undefined && metrics.encodeMs < 650 / (ladder[level - 1] ?? fps) &&
      metrics.limitation === 'none'
    pressure = busy ? pressure + 1 : 0
    healthy = !busy && headroom ? healthy + 1 : 0
    if (pressure >= pressureSamples && time - lastChange >= 15000 && level < ladder.length - 1) level++
    if (healthy >= 8 && time - lastChange >= 45000 && level > 0) level--
    if (ladder[level] === fps) return
    lastChange = time
    pressure = healthy = 0
    return ladder[level]
  }
}

export async function setPlaybackCeiling(sender: RTCRtpSender, fps: number) {
  const parameters = sender.getParameters()
  if (!parameters.encodings?.length) throw new Error('This browser has no configurable video sender.')
  if (parameters.encodings.every(layer => layer.maxFramerate === fps)) return
  for (const layer of parameters.encodings) layer.maxFramerate = fps
  await sender.setParameters(parameters)
}
