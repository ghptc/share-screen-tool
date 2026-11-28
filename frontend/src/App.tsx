import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { ConnectionState, Room, RoomEvent } from 'livekit-client'
import CloudflareStage from './CloudflareStage'
import InvitationRooms from './InvitationRooms'
import ScreenSharing from './ScreenSharing'
import type { JoinResult } from './Rooms'
import { endRoomEntry, rememberDeadline, roomEntry } from './roomEntry'
import { createSessionDiagnostics, responseCorrelation } from './sessionDiagnostics'
import './player.css'

function Player({ channel }: {channel?: string}) {
  const diagnostics = useMemo(() => channel ? createSessionDiagnostics() : undefined, [channel])
  const [session, setSession] = useState<{ room: Room; credentials: JoinResult } | null>(null)
  const [prototypePeer, setPrototypePeer] = useState<{identity: string; control: string; canPublish: boolean} | null>(null)
  const [state, setState] = useState('Connecting')
  const [error, setError] = useState('')
  const [signIn, setSignIn] = useState(false)
  const expireCurrent = useRef<() => void>(() => {})
  const [attempt, setAttempt] = useState(0)
  const denyRoom = useCallback((reason: string) => {
    diagnostics?.record('auth', 'denied')
    const login = reason === 'identity_revoked' || reason === 'session_missing'
    setSignIn(login)
    setPrototypePeer(null)
    setState('Unavailable')
    if (login) setError('Your room session ended. Sign in to request fresh access.')
    else if (['voice_absent', 'voice_channel_changed', 'voice_epoch_changed'].includes(reason))
      setError('Voice membership ended. Join the associated Discord voice channel to request fresh access.')
    else setError('Access to this Discord room was denied.')
  }, [diagnostics])
  useEffect(() => {
    const controller = new AbortController()
    let entry = channel ? roomEntry(channel) : undefined
    let ended = false
    let expiryTimer: number | undefined
    function expire() {
      if (ended) return
      ended = true
      diagnostics?.record('auth', 'expired')
      if (entry) endRoomEntry(entry)
      controller.abort()
      window.clearTimeout(timer)
      disposeRoom()
      setState('Expired')
      setError('')
    }
    expireCurrent.current = expire
    function checkDeadline() {
      if (entry?.ended || (entry?.deadline !== undefined && Date.now() >= entry.deadline)) expire()
      return ended
    }
    let room: Room | undefined
    let timer: number | undefined
    let failures = 0
    let joining = false
    function connectionChanged(next: ConnectionState) {
      if (controller.signal.aborted) return
      if (next === ConnectionState.Connected) setState('Connected')
      else if (next === ConnectionState.Connecting) setState('Connecting')
      else setState('Reconnecting')
    }
    function disposeRoom() {
      if (room) {
        room.off(RoomEvent.ConnectionStateChanged, connectionChanged)
        room.off(RoomEvent.Disconnected, retry)
        void room.disconnect()
        room = undefined
      }
      setSession(null)
      setPrototypePeer(null)
    }
    function retry() {
      disposeRoom()
      if (controller.signal.aborted) return
      window.clearTimeout(timer)
      setState('Reconnecting')
      if (failures === 0) diagnostics?.record('player', 'disconnected')
      timer = window.setTimeout(join, Math.min(15000, 800 * 2 ** Math.min(failures++, 5)))
    }
    async function join() {
      if (controller.signal.aborted || joining || checkDeadline()) return
      joining = true
      setError('')
      try {
        const requestedAt = Date.now()
        const response = await fetch(channel ? '/api/discord/'+channel+'/join' : '/player/join', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', ...(entry && { 'X-Whiterun-Entry': entry.key }),
            ...(diagnostics && { 'X-Diagnostic-Player': diagnostics.player }) },
          body: '{}',
          cache: 'no-store', credentials: 'same-origin',
          signal: AbortSignal.any([controller.signal, AbortSignal.timeout(8000)]),
        })
        if (controller.signal.aborted || checkDeadline()) return
        diagnostics?.identify(response.headers)
        diagnostics?.record('auth', 'join', { ...responseCorrelation(response.headers), metrics: { status: response.status } })
        if (entry && response.status === 410) { expire(); return }
        if (entry?.deadline && response.status === 401) {
          denyRoom('session_missing')
          return
        }
        if (channel && response.status === 401) {
          window.location.replace('/api/discord/auth/'+channel)
          return
        }
        if (response.status === 403 || response.status === 404) {
          const failure = await response.json().catch(() => ({}))
          if (controller.signal.aborted) return
          if (channel) denyRoom(failure?.reason ?? 'authorization_denied')
          else {
            setState('Unavailable')
            setError('Local access is unavailable. Open the player from its localhost address.')
          }
          return
        }
        if (!response.ok) throw new Error()
        const credentials: JoinResult & { transport?: string; expiresAt: string; serverTime: string } = await response.json()
        if (controller.signal.aborted) return
        if (entry && credentials.transport === 'cloudflare-prototype') {
          const granted = rememberDeadline(entry, credentials.expiresAt, credentials.serverTime, requestedAt)
          entry = granted
          if (checkDeadline()) return
          expiryTimer = window.setTimeout(expire, granted.deadline - Date.now())
          if (failures) diagnostics?.record('player', 'recovered')
          setPrototypePeer({
            identity: credentials.identity,
            control: credentials.nativeAudioControl ?? '',
            canPublish: credentials.canPublish === true,
          })
          setState('Connected')
          return
        }
        const current = new Room({ adaptiveStream: false, dynacast: true })
        room = current
        current.on(RoomEvent.ConnectionStateChanged, connectionChanged)
        await current.connect(credentials.serverUrl, credentials.token, { autoSubscribe: true })
        if (controller.signal.aborted || room !== current) {
          void current.disconnect()
          return
        }
        current.on(RoomEvent.Disconnected, retry)
        failures = 0
        setState('Connected')
        setSession({ room: current, credentials })
      } catch {
        if (!controller.signal.aborted) retry()
      } finally {
        joining = false
      }
    }
    setState('Connecting')
    function restore(event: PageTransitionEvent) {
      if (!checkDeadline() && event.persisted) setAttempt(value => value + 1)
    }
    window.addEventListener('pageshow', restore)
    document.addEventListener('visibilitychange', checkDeadline)
    void Promise.resolve().then(join)
    return () => {
      controller.abort()
      window.removeEventListener('pageshow', restore)
      document.removeEventListener('visibilitychange', checkDeadline)
      window.clearTimeout(timer)
      window.clearTimeout(expiryTimer)
      disposeRoom()
    }
  }, [attempt, channel, denyRoom, diagnostics])
  return (
    <main className="player" aria-label="Screen Share player">
      <header className="player-header">
        <span className="connection" role="status" data-connected={state === 'Connected'}>
          <i />
          {state}
        </span>
      </header>
      {prototypePeer && channel ? (
        <CloudflareStage
          key={prototypePeer.identity}
          channel={channel}
          identity={prototypePeer.identity}
          sessionDiagnostics={diagnostics}
          control={prototypePeer.control}
          canPublish={prototypePeer.canPublish}
          onExpired={() => expireCurrent.current()}
          onDenied={denyRoom}
        />
      ) : session ? (
        <ScreenSharing
          player
          channel={channel}
          room={session.room}
          canPublish={session.credentials.canPublish}
          nativeAudioControl={session.credentials.nativeAudioControl}
        />
      ) : (
        <div className="player-empty">
          <span className="standby-screen" aria-hidden="true" />
          <h2>{state === 'Expired' ? 'Session expired' : error ? 'Player unavailable' : state === 'Reconnecting' ? 'Reconnecting…' : 'Connecting…'}</h2>
          {error && state !== 'Expired' && <p role="alert">{error}</p>}
          {diagnostics && ['Unavailable', 'Expired', 'Reconnecting'].includes(state) &&
            <button onClick={() => diagnostics.export()}>Export incident diagnostics</button>}
          {channel && (state === 'Expired' || signIn) ? (
            <a href={'/api/discord/auth/' + channel}>Sign in with Discord</a>
          ) : state !== 'Expired' && (error || state === 'Reconnecting') && (
            <button onClick={() => (error ? location.reload() : setAttempt((n) => n + 1))}>
              Retry connection
            </button>
          )}
        </div>
      )}
    </main>
  )
}

export default function App() {
  const url = new URL(window.location.href)
  const channel = /^\/r\/([A-Za-z0-9_-]{32})$/.exec(url.pathname)
  if(channel) return <Player channel={channel[1]} />
  if(url.pathname.startsWith('/r/')) return <main className="player"><div className="player-empty" role="alert">Room link unavailable.</div></main>
  const invitation = ['room', 'invite', 'publish'].some(
    (k) => url.searchParams.has(k) || new URLSearchParams(url.hash.slice(1)).has(k),
  )
  return url.pathname === '/' && !invitation ? <Player /> : <InvitationRooms />
}
