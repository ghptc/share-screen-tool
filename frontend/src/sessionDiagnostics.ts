import { measureMedia, sampleReport, type MediaMetrics, type StatsSample } from './mediaStats'

type Scalars = Record<string, number | undefined>
type Event = { at: number; event: string; code: string; flow?: string; request?: string; media?: string; metrics?: Scalars }
const uuid = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/
const diagnosticID = /^[A-Za-z0-9_-]{22,43}$/
const maxPending = 64
export function createSessionDiagnostics() {
  const player = crypto.randomUUID()
  const history: Event[] = []
  let pending: Event[] = []
  let session: string | undefined
  let room: string | undefined
  let sending = false
  let enabled = true
  return {
    player,
    identify(headers: Headers) {
      const value = headers.get('X-Session-Correlation')
      const roomValue = headers.get('X-Diagnostic-Room')
      if (value && diagnosticID.test(value)) session = value
      if (roomValue && diagnosticID.test(roomValue)) room = roomValue
    },
    record(event: string, code: string, details: Omit<Event, 'at' | 'event' | 'code'> = {}) {
      const entry = { at: Date.now(), event, code, ...details }
      history.push(entry)
      if (history.length > 240) history.shift()
      pending.push(entry)
      if (pending.length > maxPending) pending.shift()
    },
    async flush(url: string, peer: string, keepalive = false) {
      if (!enabled || !session || !pending.length || sending) return
      const cutoff = Date.now() - 30 * 60 * 1000
      pending = pending.filter(event => event.at >= cutoff)
      const events = pending.splice(0, 12)
      if (!events.length) return
      sending = true
      try {
        const result = await fetch(url, {
          method: 'POST', cache: 'no-store', credentials: 'same-origin', keepalive,
          headers: { 'Content-Type': 'application/json', 'X-Whiterun-Peer': peer, 'X-Diagnostic-Player': player },
          signal: AbortSignal.timeout(5000),
          body: JSON.stringify({ events }),
        })
        if (result.status === 404 || result.status === 410) enabled = false
        // Each batch has one attempt. A slow ingest path cannot accumulate retries.
      } catch { /* Incident export remains available locally. */ }
      finally { sending = false }
    },
    export() {
      const url = URL.createObjectURL(new Blob([JSON.stringify({
        version: 1, session, room, player, summary: summarizeIncident(history), events: history,
      }, null, 2)],
        { type: 'application/json' }))
      const link = document.createElement('a')
      link.href = url
      link.download = 'screen-share-incident.json'
      link.click()
      setTimeout(() => URL.revokeObjectURL(url), 1000)
    },
  }
}

function summarizeIncident(events: Event[]) {
  const flows = new Map<string, { media?: string; video?: string; audio?: string; playback?: string; volume?: number; muted?: boolean }>()
  let connection: string | undefined
  let authorization: string | undefined
  for (const event of events) {
    if (event.event === 'player') connection = event.code
    if (event.event === 'auth') authorization = event.code
    const key = event.flow ?? event.media
    if (!key) continue
    const summary = flows.get(key) ?? {}
    flows.set(key, summary)
    if (event.media) summary.media = event.media
    if (event.event === 'audio') summary.audio = event.code
    if (event.event === 'playback') summary.playback = event.code
    const m = event.metrics
    if (!m) continue
    if (m.volume !== undefined) summary.volume = m.volume
    if (m.muted !== undefined) summary.muted = !!m.muted
    if (event.event !== 'sample') continue
    if (event.code === 'video_send') {
      if (m.limit === 1 || (m.captureFps ?? 0) > (m.fps ?? 0) * 1.25 && (m.encodeMs ?? 0) > 16)
        summary.video = 'encoder_pressure'
      else if (m.limit === 2) summary.video = 'uplink_pressure'
      else if (m.captureFps !== undefined && m.captureFps < 5) summary.video = 'low_source_cadence'
    }
    if (event.code === 'video_receive') {
      if (m.loss !== undefined && m.loss >= 2) summary.video = 'receiver_transport_loss'
      else if (m.rtpFps !== undefined && m.fps !== undefined && m.rtpFps > 1.25 * m.fps) summary.video = 'decode_gap'
      else if (m.fps !== undefined && m.displayedFps !== undefined && !m.hidden && !m.paused && m.fps > 1.25 * m.displayedFps)
        summary.video = 'presentation_gap'
    }
    if (event.code === 'audio_receive') {
      if (m.packetsPerSecond === 0) summary.audio = 'no_inbound_rtp'
      else if ((m.samples ?? 0) > 0) summary.audio = m.signalPresent === 1 ? 'decoded_signal' : 'decoded_samples'
      else if ((m.packetsPerSecond ?? 0) > 0) summary.audio = 'inbound_rtp'
    }
  }
  return { connection, authorization, flows: Object.fromEntries(flows) }
}

export type SessionDiagnostics = ReturnType<typeof createSessionDiagnostics>

export function responseCorrelation(headers: Headers) {
  const request = headers.get('X-Diagnostic-Request')
  const media = headers.get('X-Diagnostic-Media')
  return { request: request && uuid.test(request) ? request : undefined,
    media: media && diagnosticID.test(media) ? media : undefined }
}

function implementation(value?: string) {
  if (!value) return
  // Classify known backend names without emitting arbitrary driver or device strings.
  if (/openh264/i.test(value)) return 'openh264'
  if (/libvpx/i.test(value)) return 'libvpx'
  if (/dav1d/i.test(value)) return 'dav1d'
  if (/libaom/i.test(value)) return 'libaom'
  if (/videotoolbox/i.test(value)) return 'videotoolbox'
  if (/mediafoundation/i.test(value)) return 'mediafoundation'
  if (/vaapi/i.test(value)) return 'vaapi'
  return 'other'
}
const codecs = ['vp8', 'vp9', 'h264', 'av1', 'h265', 'opus']
const implementations = ['openh264', 'libvpx', 'dav1d', 'libaom', 'videotoolbox', 'mediafoundation', 'vaapi', 'other']
const limitations = ['none', 'cpu', 'bandwidth', 'other']

function numeric(metrics: Scalars) {
  return Object.fromEntries(Object.entries(metrics).filter(([, value]) => value !== undefined && Number.isFinite(value) && value >= 0)
    .map(([key, value]) => [key, Math.min(1e10, Math.round(value! * 1000) / 1000)]))
}

export function samplePeer(pc: RTCPeerConnection, local: boolean, audio: boolean, element: () => HTMLMediaElement | undefined) {
  let previous: StatsSample | undefined
  let lastVideo: HTMLVideoElement | undefined
  let playback: VideoPlaybackQuality | undefined
  let previousTime = 0
  let latencyMs: number | undefined
  let frameCallback: number | undefined
  let active = true
  return {
    stop() {
      active = false
      if (frameCallback !== undefined) lastVideo?.cancelVideoFrameCallback?.(frameCallback)
    },
    async read(): Promise<{ media: MediaMetrics; metrics: Scalars } | undefined> {
      if (!pc.getStats || !active) return
      const current = sampleReport(await pc.getStats())
      if (!active) return
      const m = measureMedia(current, previous, local, audio ? 'audio' : 'video', 15000)
      previous = current
      const track = local ? pc.getSenders().find(s => s.track?.kind === (audio ? 'audio' : 'video'))?.track :
        pc.getReceivers?.().find(r => r.track.kind === (audio ? 'audio' : 'video'))?.track
      const settings = track?.getSettings?.()
      const el = element()
      const video = el instanceof HTMLVideoElement ? el : undefined
      const quality = video?.getVideoPlaybackQuality?.()
      const now = performance.now()
      const elapsed = now - previousTime
      const samePresentation = video && video === lastVideo && !video.paused && !document.hidden && elapsed > 0 && elapsed < 15000
      const displayed = samePresentation && quality && playback
        ? ((quality.totalVideoFrames - playback.totalVideoFrames) - (quality.droppedVideoFrames - playback.droppedVideoFrames)) * 1000 / elapsed
        : undefined
      if (frameCallback !== undefined) lastVideo?.cancelVideoFrameCallback?.(frameCallback)
      const captureToDisplay = samePresentation ? latencyMs : undefined
      latencyMs = undefined
      if (!local && video && !video.paused) frameCallback = video.requestVideoFrameCallback?.((_, metadata) => {
        if (metadata.captureTime !== undefined) latencyMs = metadata.expectedDisplayTime - metadata.captureTime
      })
      lastVideo = video
      playback = quality
      previousTime = now
      const codec = m.codec?.split('/')[1]?.toLowerCase()
      const impl = implementation(local ? m.encoder : m.decoder)
      return { media: m, metrics: numeric({
        fps: m.fps, captureFps: m.captureFps, rtpFps: m.transportFps, displayedFps: displayed,
        width: m.width, height: m.height, nativeWidth: settings?.width, nativeHeight: settings?.height,
        displayWidth: video?.videoWidth, displayHeight: video?.videoHeight,
        kbps: m.bitrateBps === undefined ? undefined : m.bitrateBps / 1000,
        loss: m.lossPercent, rttMs: m.rttMs, jitterMs: m.jitterMs, bufferMs: m.jitterBufferMs,
        sendDelayMs: m.sendDelayMs, encodeMs: m.encodeMs, decodeMs: m.decodeMs,
        drops: m.dropped, freezes: m.freezes, freezeMs: m.freezeMs, displayDrops: quality?.droppedVideoFrames,
        limit: limitations.indexOf(m.limitation ?? ''), cpuMs: m.cpuMs, bandwidthMs: m.bandwidthMs,
        codec: codecs.indexOf(codec ?? ''), implementation: implementations.indexOf(impl ?? ''),
        efficient: m.powerEfficient === undefined ? undefined : Number(m.powerEfficient),
        captureToDisplay, packetsPerSecond: m.packetsPerSecond, samples: m.receivedSamples, concealed: m.concealedSamples,
        signalPresent: m.audioEnergyDelta === undefined ? undefined : Number(m.audioEnergyDelta > 0),
        trackMuted: track ? Number(track.muted) : undefined, trackLive: track ? Number(track.readyState === 'live') : undefined,
        paused: el ? Number(el.paused) : undefined, volume: audio && el ? el.volume * 100 : undefined,
        muted: audio && el ? Number(el.muted) : undefined, hidden: video ? Number(document.hidden || !!video.closest('[hidden]')) : undefined,
      }) }
    },
  }
}
