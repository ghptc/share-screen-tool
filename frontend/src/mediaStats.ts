// Counter samples are per RTP stream ID. Never add simulcast FPS values.
export type MediaStat = RTCStats & {
  kind?: string; mediaType?: string; codecId?: string; mimeType?: string; active?: boolean
  bytesSent?: number; bytesReceived?: number; packetsSent?: number; packetsReceived?: number; packetsLost?: number
  frames?: number; framesDropped?: number; encoderImplementation?: string; qualityLimitationReason?: string; mediaSourceId?: string
  qpSum?: number; decoderImplementation?: string; powerEfficientEncoder?: boolean; powerEfficientDecoder?: boolean; totalDecodeTime?: number
  framesEncoded?: number; framesDecoded?: number; frameWidth?: number; frameHeight?: number
  framesSent?: number; framesReceived?: number; framesPerSecond?: number; freezeCount?: number
  framesRendered?: number; totalInterFrameDelay?: number; totalSquaredInterFrameDelay?: number
  keyFramesEncoded?: number; keyFramesDecoded?: number; totalEncodeTime?: number
  totalSamplesReceived?: number; concealedSamples?: number; jitterBufferDelay?: number; jitterBufferEmittedCount?: number
  jitter?: number; targetBitrate?: number; availableOutgoingBitrate?: number; totalAudioEnergy?: number
  totalPacketSendDelay?: number; totalFreezesDuration?: number
  qualityLimitationDurations?: { cpu?: number; bandwidth?: number }
  localId?: string; remoteId?: string; fractionLost?: number; roundTripTime?: number
  selectedCandidatePairId?: string; currentRoundTripTime?: number; state?: string; dtlsState?: string
}
export type StatsSample = Map<string, MediaStat>
export type MediaMetrics = {
  direction: 'outbound' | 'inbound'; width?: number; height?: number; fps?: number; bitrateBps?: number
  codec?: string; packetsLost?: number; lossPercent?: number; rttMs?: number; iceState?: string; dtlsState?: string
  captureFps?: number; dropped?: number; encoder?: string; limitation?: string
  transportFps?: number; jitterMs?: number; targetBps?: number; availableBps?: number; freezes?: number
  packetsPerSecond?: number; audioEnergyDelta?: number
  keyFrames?: number; encodeMs?: number; jitterBufferMs?: number; receivedSamples?: number; concealedSamples?: number
  meanQp?: number; frameIntervalDeviationMs?: number; powerEfficient?: boolean; decoder?: string; decodeMs?: number
  sendDelayMs?: number; freezeMs?: number; cpuMs?: number; bandwidthMs?: number
  layers: number
}
export function sampleReport(report: RTCStatsReport): StatsSample {
  const result: StatsSample = new Map()
  report.forEach(value => result.set(value.id, value as MediaStat))
  return result
}
function finite(value: number | undefined): value is number { return typeof value === 'number' && Number.isFinite(value) }
export function measureMedia(current: StatsSample, previous: StatsSample | undefined, local: boolean, kind: 'video' | 'audio' = 'video', maxGapMs = 10000): MediaMetrics {
  function delta(row: MediaStat, field: keyof MediaStat): number | undefined {
    const before = previous?.get(row.id)
    const value = row[field]; const old = before?.[field]
    if (!before || typeof value !== 'number' || typeof old !== 'number' || !Number.isFinite(value) || !Number.isFinite(old)) return
    const elapsed = row.timestamp - before.timestamp
    if (!Number.isFinite(elapsed) || elapsed <= 0 || elapsed > maxGapMs || value < old) return
    return value - old
  }
  function perSecond(row: MediaStat, field: keyof MediaStat): number | undefined {
    const change = delta(row, field)
    const before = previous?.get(row.id)
    return change === undefined || !before ? undefined : change * 1000 / (row.timestamp - before.timestamp)
  }
  const direction = local ? 'outbound' : 'inbound'
  const streams = [...current.values()].filter(row => {
    if (row.type !== `${direction}-rtp` || (row.kind || row.mediaType) !== kind || row.active === false) return false
    const mime = current.get(row.codecId || '')?.mimeType?.toLowerCase()
    return !mime || !/\/(rtx|red|ulpfec|flexfec)/.test(mime)
  })
  const bytes = local ? 'bytesSent' : 'bytesReceived'
  const frames = local ? 'framesEncoded' : 'framesDecoded'
  const active = streams.filter(row => (perSecond(row, bytes) ?? 0) > 0 || (perSecond(row, frames) ?? 0) > 0)
  const best = [...(active.length ? active : streams)].sort((a,b) => (b.frameWidth ?? 0)*(b.frameHeight ?? 0) - (a.frameWidth ?? 0)*(a.frameHeight ?? 0))[0]
  const rates = streams.map(row => perSecond(row, bytes))
  const bitrateBps = rates.length && rates.every(finite) ? rates.reduce((sum, rate) => sum + rate, 0) * 8 : undefined
  const remote = best && [...current.values()].find(row => row.type === 'remote-inbound-rtp' && (row.localId === best.id || best.remoteId === row.id))
  let lossPercent: number | undefined
  let packetsLost: number | undefined
  if (local) {
    packetsLost = remote?.packetsLost
    if (finite(remote?.fractionLost)) lossPercent = Math.max(0, Math.min(1, remote.fractionLost)) * 100
  } else if (best) {
    packetsLost = best.packetsLost
    const received = delta(best, 'packetsReceived')
    const before = previous?.get(best.id)
    // Late packets can reduce the cumulative lost counter; do not report negative loss.
    if (finite(received) && finite(best.packetsLost) && finite(before?.packetsLost)) {
      const lost = Math.max(0, best.packetsLost - before.packetsLost)
      if (received + lost > 0) lossPercent = lost * 100 / (received + lost)
    }
  }
  const transport = [...current.values()].find(row => row.type === 'transport' && row.selectedCandidatePairId)
  const pair = current.get(transport?.selectedCandidatePairId || '')
  const rtt = remote?.roundTripTime ?? pair?.currentRoundTripTime
  const source = current.get(best?.mediaSourceId || '')
  const jitter = local ? remote?.jitter : best?.jitter
  const energy = local ? source : best
  let frameIntervalDeviationMs: number | undefined
  if (!local && kind === 'video' && best) {
    const count = delta(best, 'framesRendered')
    const delay = delta(best, 'totalInterFrameDelay')
    const squared = delta(best, 'totalSquaredInterFrameDelay')
    if (count && count > 1 && finite(delay) && finite(squared))
      frameIntervalDeviationMs = 1000 * Math.sqrt(Math.max(0, squared / count - (delay / count) ** 2))
  }
  const encoded = best && delta(best, 'framesEncoded')
  const encodeTime = best && delta(best, 'totalEncodeTime')
  const decoded = best && delta(best, 'framesDecoded')
  const decodeTime = best && delta(best, 'totalDecodeTime')
  const emitted = best && delta(best, 'jitterBufferEmittedCount')
  const bufferDelay = best && delta(best, 'jitterBufferDelay')
  const qp = best && delta(best, 'qpSum')
  const frameCount = local ? encoded : decoded
  const sent = best && delta(best, 'packetsSent')
  const sendDelay = best && delta(best, 'totalPacketSendDelay')
  return { direction,
    sendDelayMs: sent && finite(sendDelay) ? 1000 * sendDelay / sent : undefined,
    freezeMs: best?.totalFreezesDuration === undefined ? undefined : 1000 * best.totalFreezesDuration,
    cpuMs: best?.qualityLimitationDurations?.cpu === undefined ? undefined : 1000 * best.qualityLimitationDurations.cpu,
    bandwidthMs: best?.qualityLimitationDurations?.bandwidth === undefined ? undefined : 1000 * best.qualityLimitationDurations.bandwidth,
    meanQp: frameCount && finite(qp) ? qp / frameCount : undefined, decoder: best?.decoderImplementation,
    powerEfficient: local ? best?.powerEfficientEncoder : best?.powerEfficientDecoder,
    decodeMs: decoded && finite(decodeTime) ? 1000 * decodeTime / decoded : undefined,
    keyFrames: local ? best?.keyFramesEncoded : best?.keyFramesDecoded,
    encodeMs: encoded && finite(encodeTime) ? 1000 * encodeTime / encoded : undefined,
    jitterBufferMs: emitted && finite(bufferDelay) ? 1000 * bufferDelay / emitted : undefined,
    receivedSamples: best && delta(best, 'totalSamplesReceived'),
    concealedSamples: best && delta(best, 'concealedSamples'), captureFps: source?.frames === undefined ? source?.framesPerSecond : perSecond(source, 'frames'),
    transportFps: best ? perSecond(best, local ? 'framesSent' : 'framesReceived') : undefined,
    jitterMs: finite(jitter) ? jitter * 1000 : undefined, targetBps: best?.targetBitrate,
    frameIntervalDeviationMs,
    availableBps: pair?.availableOutgoingBitrate, freezes: best?.freezeCount,
    packetsPerSecond: best ? perSecond(best, local ? 'packetsSent' : 'packetsReceived') : undefined,
    audioEnergyDelta: energy ? delta(energy, 'totalAudioEnergy') : undefined,
    dropped: best?.framesDropped, encoder: best?.encoderImplementation, limitation: best?.qualityLimitationReason, width: best?.frameWidth, height: best?.frameHeight,
    fps: best ? perSecond(best, frames) : undefined, bitrateBps,
    codec: current.get(best?.codecId || '')?.mimeType, packetsLost, lossPercent,
    rttMs: finite(rtt) && rtt >= 0 ? rtt * 1000 : undefined,
    iceState: pair?.state, dtlsState: transport?.dtlsState, layers: streams.length }
}
