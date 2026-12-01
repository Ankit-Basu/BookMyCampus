import { PhoneDisconnect, PhoneIncoming, VideoCamera } from '@phosphor-icons/react'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import { useLocation, useNavigate } from 'react-router-dom'

import { api } from '../lib/api'

type Ringing = { id: number; other: { name: string; role: string } }

/** Shows "X is calling" with Accept / Decline on any page while someone is ringing you. */
export default function IncomingCall() {
  const nav = useNavigate()
  const { pathname } = useLocation()
  const qc = useQueryClient()
  const onCallPage = pathname.startsWith('/call/')
  const { data } = useQuery({
    queryKey: ['calls-incoming'],
    queryFn: () => api.get<Ringing[]>('/calls/incoming').then((r) => r.data),
    refetchInterval: 3000,
    enabled: !onCallPage,
  })
  const c = data?.[0]
  if (!c || onCallPage) return null

  const decline = async () => {
    await api.post(`/calls/${c.id}/decline`).catch(() => {})
    qc.invalidateQueries({ queryKey: ['calls-incoming'] })
  }
  return (
    <div
      role="alertdialog"
      aria-label={`Incoming video call from ${c.other.name}`}
      className="glass pad"
      style={{ position: 'fixed', left: 20, bottom: 20, zIndex: 80, width: 'min(360px, calc(100vw - 40px))', borderRadius: 18, border: '1px solid var(--brand)', boxShadow: '0 18px 50px rgba(0,0,0,.45)' }}
    >
      <div className="row" style={{ gap: 12, alignItems: 'center' }}>
        <div style={{ width: 44, height: 44, borderRadius: '50%', display: 'grid', placeItems: 'center', background: 'var(--brand)', color: '#fff', animation: 'call-pulse 1.2s ease-in-out infinite' }}>
          <VideoCamera size={22} weight="fill" />
        </div>
        <div className="grow" style={{ minWidth: 0 }}>
          <div className="eyebrow">Incoming video call</div>
          <strong className="truncate" style={{ display: 'block' }}>{c.other.name}</strong>
          <span className="muted" style={{ fontSize: 12.5 }}>{c.other.role}</span>
        </div>
      </div>
      <div className="row" style={{ gap: 8, marginTop: 12 }}>
        <button className="key key-mint grow" onClick={() => nav(`/call/${c.id}?accept=1`)}><PhoneIncoming weight="bold" /> Accept</button>
        <button className="key key-coral grow" onClick={decline}><PhoneDisconnect weight="bold" /> Decline</button>
      </div>
    </div>
  )
}
