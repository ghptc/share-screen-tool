export function clientPlatform() {
  return /^Win/i.test(navigator.platform) ? 'windows' : /^Linux/i.test(navigator.platform) ? 'linux' : 'other'
}
export function clientBrowser() {
  const ua = navigator.userAgent
  return /Firefox\b/.test(ua) ? 'firefox' : /Edg\//.test(ua) ? 'edge' :
    /Chrom(?:e|ium)\//.test(ua) ? 'chromium' : /Safari\//.test(ua) ? 'safari' : 'other'
}

// Chromium supplies these scope indicators for its capture devices. A picker
// hint is insufficient, especially where Chromium can offer system fallback.
const labels: Record<string, string> = { window: 'Application Audio', monitor: 'System Audio', browser: 'Tab audio' }
export function displayAudio(surface: string, tracks: MediaStreamTrack[], requested: boolean, trustedScope: boolean) {
  const label = labels[surface]
  const track = requested && trustedScope && label ? tracks.find(t => t.readyState === 'live' && t.label === label) : undefined
  const reason = !requested ? 'audio_off' : track ? 'audio_connecting' :
    tracks.some(t => t.readyState === 'live') ? 'audio_scope_unknown' : tracks.length ? 'audio_ended' :
    surface === 'window' ? 'audio_no_window' : surface === 'monitor' ? 'audio_no_monitor' :
    surface === 'browser' ? 'audio_no_tab' : 'audio_no_track'
  return { track, reason }
}

export const audioMessages: Record<string, string> = {
  audio_off: 'Share audio was off.',
  audio_connecting: 'Connecting screen audio…',
  audio_scope_unknown: 'The browser did not identify audio scoped to the selected surface.',
  audio_scope_window: 'The browser did not identify application-only audio for this window.',
  audio_ended: 'The capture audio track ended.',
  audio_no_window: 'The browser returned no window audio. Share again if the picker offers application audio.',
  audio_no_monitor: 'Share again and enable system audio for Entire Screen if offered.',
  audio_no_tab: 'Share again and enable tab audio in the browser picker.',
  audio_no_track: 'The browser returned no audio track.',
  audio_browser_unsupported: 'Firefox screen sharing does not supply native browser audio. Use the Linux application-audio helper.',
  audio_helper_pending: 'Waiting for the publisher to share audio with the Linux helper.',
  audio_helper_unavailable: 'The publisher’s Linux audio launcher is unavailable.',
  audio_helper_failed: 'The publisher’s Linux audio helper stopped or could not connect.',
  audio_publish_failed: 'Screen audio could not connect.',
  audio_published: 'Screen audio published.',
}
