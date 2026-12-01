import { Microphone, MicrophoneSlash, PhoneDisconnect, PhoneIncoming, VideoCamera, VideoCameraSlash } from '@phosphor-icons/react'
import { useEffect, useRef, useState } from 'react'
import { Link, useNavigate, useParams, useSearchParams } from 'react-router-dom'
import { toast } from 'sonner'

import { api, errorMessage, getTokens } from '../lib/api'
import { useAuth } from '../lib/auth'

type CallInfo = {
  id: number
  status: 'ringing' | 'active' | 'declined' | 'missed' | 'ended'
  status_label: string
  role: 'caller' | 'callee'
  other: { id: number; name: string; role: string }
  answered_at: string | null
}
type Signal = { id: number; kind: 'offer' | 'answer' | 'ice'; payload: RTCSessionDescriptionInit | RTCIceCandidateInit }
type Phase = 'loading' | 'incoming' | 'ringing' | 'connecting' | 'live' | 'over'

const ICE_SERVERS: RTCIceServer[] = [{ urls: 'stun:stun.l.google.com:19302' }]
const POLL_MS = 800
const OVER = ['declined', 'missed', 'ended']

/** A moving name card, used as the video when the camera is busy or missing, so the call still connects. */
function nameCardStream(name: string): { stream: MediaStream; stop: () => void } {
  const canvas = document.createElement('canvas')
  canvas.width = 640
  canvas.height = 360
  const ctx = canvas.getContext('2d')!
  const initials = name.split(' ').map((p) => p[0]).slice(0, 2).join('').toUpperCase()
  let t = 0
  const draw = () => {
    t += 1
    const g = ctx.createLinearGradient(0, 0, 640, 360)
    g.addColorStop(0, '#3b0d0c')
    g.addColorStop(1, '#c2410c')
    ctx.fillStyle = g
    ctx.fillRect(0, 0, 640, 360)
    const r = 70 + Math.sin(t / 8) * 6
    ctx.beginPath()
    ctx.arc(320, 160, r, 0, Math.PI * 2)
    ctx.fillStyle = 'rgba(255,255,255,0.16)'
    ctx.fill()
    ctx.fillStyle = '#fff'
    ctx.textAlign = 'center'
    ctx.font = 'bold 64px sans-serif'
    ctx.fillText(initials, 320, 182)
    ctx.font = '22px sans-serif'
    ctx.fillText(name, 320, 290)
  }
  draw()
  const timer = window.setInterval(draw, 1000 / 12)
  return { stream: canvas.captureStream(12), stop: () => window.clearInterval(timer) }
}

/** Camera + mic if we can; mic + name card if the camera is busy (e.g. another browser has it); else just the card. */
async function getMedia(name: string): Promise<{ stream: MediaStream; note: string; stop: () => void }> {
  const md = navigator.mediaDevices
  try {
    return { stream: await md.getUserMedia({ video: true, audio: true }), note: '', stop: () => {} }
  } catch {
    /* fall through */
  }
  const card = nameCardStream(name)
  try {
    const audio = await md.getUserMedia({ audio: true })
    audio.getAudioTracks().forEach((t) => card.stream.addTrack(t))
    return { ...card, note: 'Camera not available (another browser may be using it), so a name card is shown instead.' }
  } catch {
    return { ...card, note: 'No camera or microphone available, so a name card is shown instead.' }
  }
}

function useTimer(since: string | null) {
  const [now, setNow] = useState(Date.now())
  useEffect(() => {
    if (!since) return
    const t = window.setInterval(() => setNow(Date.now()), 1000)
    return () => window.clearInterval(t)
  }, [since])
  if (!since) return ''
  const s = Math.max(0, Math.floor((now - new Date(since).getTime()) / 1000))
  return `${String(Math.floor(s / 60)).padStart(2, '0')}:${String(s % 60).padStart(2, '0')}`
}

export default function CallPage() {
  const { id } = useParams()
  const [params] = useSearchParams()
  const nav = useNavigate()
  const { user } = useAuth()
  const [call, setCall] = useState<CallInfo | null>(null)
  const [phase, setPhase] = useState<Phase>('loading')
  const [note, setNote] = useState('')
  const [micOn, setMicOn] = useState(true)
  const [camOn, setCamOn] = useState(true)
  const [hasRemote, setHasRemote] = useState(false)

  const localVideo = useRef<HTMLVideoElement>(null)
  const remoteVideo = useRef<HTMLVideoElement>(null)
  const pc = useRef<RTCPeerConnection | null>(null)
  const local = useRef<MediaStream | null>(null)
  const stopCard = useRef<() => void>(() => {})
  const lastSignal = useRef(0)
  const pendingIce = useRef<RTCIceCandidateInit[]>([])
  const started = useRef(false)
  const closed = useRef(false)
  const timer = useTimer(phase === 'live' ? call?.answered_at ?? null : null)

  const send = (kind: Signal['kind'], payload: unknown) => api.post(`/calls/${id}/signals`, { kind, payload }).catch(() => {})

  const teardown = () => {
    if (closed.current) return
    closed.current = true
    pc.current?.close()
    local.current?.getTracks().forEach((t) => t.stop())
    stopCard.current()
  }

  /** Get media and build the peer connection. The caller also sends the offer straight away. */
  const startMedia = async (role: CallInfo['role'], otherName: string) => {
    if (started.current) return
    started.current = true
    const media = await getMedia(user?.name ?? 'You')
    if (closed.current) {
      media.stream.getTracks().forEach((t) => t.stop())
      media.stop()
      return
    }
    local.current = media.stream
    stopCard.current = media.stop
    setNote(media.note)
    if (localVideo.current) localVideo.current.srcObject = media.stream

    const conn = new RTCPeerConnection({ iceServers: ICE_SERVERS })
    pc.current = conn
    media.stream.getTracks().forEach((t) => conn.addTrack(t, media.stream))
    conn.onicecandidate = (e) => e.candidate && send('ice', e.candidate.toJSON())
    conn.ontrack = (e) => {
      if (remoteVideo.current && remoteVideo.current.srcObject !== e.streams[0]) {
        remoteVideo.current.srcObject = e.streams[0]
        setHasRemote(true)
      }
    }
    conn.onconnectionstatechange = () => {
      if (conn.connectionState === 'connected') setPhase('live')
      if (conn.connectionState === 'failed') toast.error(`Couldn't connect to ${otherName}. Try calling again.`)
    }
    if (role === 'caller') {
      const offer = await conn.createOffer()
      await conn.setLocalDescription(offer)
      send('offer', { type: offer.type, sdp: offer.sdp })
    }
  }

  const handle = async (s: Signal) => {
    const conn = pc.current
    if (!conn) return false
    if (s.kind === 'offer') {
      await conn.setRemoteDescription(s.payload as RTCSessionDescriptionInit)
      const answer = await conn.createAnswer()
      await conn.setLocalDescription(answer)
      send('answer', { type: answer.type, sdp: answer.sdp })
    } else if (s.kind === 'answer') {
      if (!conn.currentRemoteDescription) await conn.setRemoteDescription(s.payload as RTCSessionDescriptionInit)
    } else if (s.kind === 'ice') {
      if (conn.remoteDescription) await conn.addIceCandidate(s.payload as RTCIceCandidateInit).catch(() => {})
      else pendingIce.current.push(s.payload as RTCIceCandidateInit)
    }
    if (conn.remoteDescription && pendingIce.current.length) {
      const queued = pendingIce.current
      pendingIce.current = []
      for (const c of queued) await conn.addIceCandidate(c).catch(() => {})
    }
    return true
  }

  // Load the call, answer it if we came from the Accept button, and start. Leaving the page hangs up.
  // Everything for one visit lives in this effect, so React's development double-mount can't half-close it.
  useEffect(() => {
    closed.current = false
    started.current = false
    lastSignal.current = 0
    pendingIce.current = []
    let alive = true
    // Closing the tab: a keep-alive request still reaches the server, with the sign-in token.
    const bye = () => {
      if (closed.current || !started.current) return
      const token = getTokens()?.access
      fetch(`/api/calls/${id}/end`, { method: 'POST', keepalive: true, headers: token ? { Authorization: `Bearer ${token}` } : {} }).catch(() => {})
    }
    window.addEventListener('pagehide', bye)
    ;(async () => {
      try {
        let c = (await api.get<CallInfo>(`/calls/${id}`)).data
        if (c.role === 'callee' && c.status === 'ringing' && params.get('accept') === '1') {
          c = (await api.post<CallInfo>(`/calls/${id}/answer`)).data
        }
        if (!alive) return
        setCall(c)
        if (OVER.includes(c.status)) return setPhase('over')
        if (c.role === 'callee' && c.status === 'ringing') return setPhase('incoming')
        setPhase(c.status === 'ringing' ? 'ringing' : 'connecting')
        startMedia(c.role, c.other.name)
      } catch (e) {
        if (!alive) return
        toast.error(errorMessage(e))
        setPhase('over')
      }
    })()
    return () => {
      alive = false
      window.removeEventListener('pagehide', bye)
      if (started.current && !closed.current) api.post(`/calls/${id}/end`).catch(() => {})
      teardown()
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [id])

  // Poll for the other side's signals and the call's status.
  useEffect(() => {
    if (phase === 'loading' || phase === 'over' || phase === 'incoming') return
    let stop = false
    const tick = async () => {
      if (stop) return
      try {
        const { data } = await api.get<{ status: CallInfo['status']; signals: Signal[] }>(`/calls/${id}/signals`, { params: { after: lastSignal.current } })
        if (OVER.includes(data.status)) {
          teardown()
          setCall((c) => (c ? { ...c, status: data.status } : c))
          setPhase('over')
          return
        }
        if (data.status === 'active') {
          setPhase((p) => (p === 'ringing' ? 'connecting' : p))
          setCall((c) => (c && !c.answered_at ? { ...c, status: 'active', answered_at: new Date().toISOString() } : c))
        }
        for (const s of data.signals) {
          if (!(await handle(s))) break // connection not ready yet: try this one again next tick
          lastSignal.current = s.id
        }
      } catch {
        /* network blip: try again */
      }
      if (!stop) window.setTimeout(tick, POLL_MS)
    }
    tick()
    return () => {
      stop = true
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [phase === 'loading' || phase === 'over' || phase === 'incoming', id])

  const accept = async () => {
    try {
      const c = (await api.post<CallInfo>(`/calls/${id}/answer`)).data
      setCall(c)
      setPhase('connecting')
      startMedia(c.role, c.other.name)
    } catch (e) {
      toast.error(errorMessage(e))
    }
  }
  const decline = async () => {
    await api.post(`/calls/${id}/decline`).catch(() => {})
    nav(-1)
  }
  const hangUp = async () => {
    await api.post(`/calls/${id}/end`).catch(() => {})
    teardown()
    setCall((c) => (c ? { ...c, status: 'ended' } : c))
    setPhase('over')
  }
  const toggle = (kind: 'audio' | 'video') => {
    const tracks = kind === 'audio' ? local.current?.getAudioTracks() : local.current?.getVideoTracks()
    const next = !(kind === 'audio' ? micOn : camOn)
    tracks?.forEach((t) => (t.enabled = next))
    if (kind === 'audio') setMicOn(next)
    else setCamOn(next)
  }

  const name = call?.other.name ?? '…'
  const headline =
    phase === 'incoming' ? `${name} is calling`
    : phase === 'ringing' ? `Calling ${name}…`
    : phase === 'connecting' ? `Connecting to ${name}…`
    : phase === 'live' ? name
    : phase === 'over' ? `Call ${call?.status === 'declined' ? 'declined' : call?.status === 'missed' ? 'not answered' : 'ended'}`
    : 'Loading call…'

  return (
    <div className="page">
      <div className="spread" style={{ marginBottom: 14, flexWrap: 'wrap', gap: 10 }}>
        <div>
          <div className="eyebrow">Video call{call ? ` · ${call.other.role}` : ''}</div>
          <div className="display" style={{ fontSize: 'clamp(28px,3.6vw,44px)' }}>{headline}</div>
        </div>
        {phase === 'live' && <span className="tag mono" style={{ fontSize: 14 }}>● {timer}</span>}
      </div>

      <div className="glass" style={{ position: 'relative', borderRadius: 22, overflow: 'hidden', aspectRatio: '16 / 9', maxHeight: '68vh', background: '#0c0706' }}>
        <video ref={remoteVideo} autoPlay playsInline style={{ width: '100%', height: '100%', objectFit: 'cover', display: hasRemote && phase !== 'over' ? 'block' : 'none' }} />
        {(!hasRemote || phase === 'over') && (
          <div className="col" style={{ position: 'absolute', inset: 0, alignItems: 'center', justifyContent: 'center', gap: 14, textAlign: 'center', padding: 20 }}>
            <div style={{ width: 96, height: 96, borderRadius: '50%', display: 'grid', placeItems: 'center', background: 'var(--brand)', color: '#fff', fontSize: 34, fontWeight: 750 }}>
              {name.split(' ').map((p) => p[0]).slice(0, 2).join('')}
            </div>
            <div className="muted">
              {phase === 'incoming' && 'Accept to start the video call.'}
              {phase === 'ringing' && `Waiting for ${name} to accept…`}
              {phase === 'connecting' && 'Setting up the connection…'}
              {phase === 'over' && 'You can close this page.'}
            </div>
            {phase === 'incoming' && (
              <div className="row" style={{ gap: 10 }}>
                <button className="key key-mint key-lg" onClick={accept}><PhoneIncoming weight="bold" /> Accept</button>
                <button className="key key-coral key-lg" onClick={decline}><PhoneDisconnect weight="bold" /> Decline</button>
              </div>
            )}
            {phase === 'over' && <Link to={user?.can_book_recurring ? '/meet' : '/explore'} className="key key-ghost">Back</Link>}
          </div>
        )}
        <video
          ref={localVideo}
          autoPlay
          playsInline
          muted
          style={{
            position: 'absolute', right: 14, bottom: 14, width: 'min(26%, 240px)', aspectRatio: '16 / 9', objectFit: 'cover',
            borderRadius: 14, border: '2px solid rgba(255,255,255,.25)', background: '#000', transform: note ? 'none' : 'scaleX(-1)', // mirror a real camera, not the name card
            display: started.current && phase !== 'over' && phase !== 'incoming' ? 'block' : 'none',
          }}
        />
      </div>

      {note && phase !== 'over' && <p className="muted" style={{ fontSize: 12.5, marginTop: 10 }}>{note}</p>}

      {(phase === 'ringing' || phase === 'connecting' || phase === 'live') && (
        <div className="row" style={{ gap: 10, justifyContent: 'center', marginTop: 16 }}>
          <button className="key key-ghost" onClick={() => toggle('audio')} aria-pressed={!micOn}>
            {micOn ? <Microphone weight="bold" /> : <MicrophoneSlash weight="bold" />} {micOn ? 'Mute' : 'Unmute'}
          </button>
          <button className="key key-ghost" onClick={() => toggle('video')} aria-pressed={!camOn}>
            {camOn ? <VideoCamera weight="bold" /> : <VideoCameraSlash weight="bold" />} {camOn ? 'Camera off' : 'Camera on'}
          </button>
          <button className="key key-coral" onClick={hangUp}><PhoneDisconnect weight="bold" /> Hang up</button>
        </div>
      )}
    </div>
  )
}
