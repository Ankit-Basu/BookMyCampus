import { CalendarCheck, Check, Handshake, MapPin, UsersThree, VideoCamera } from '@phosphor-icons/react'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { format, isToday, isTomorrow } from 'date-fns'
import { useMemo, useState } from 'react'
import { Link, useNavigate, useSearchParams } from 'react-router-dom'
import { toast } from 'sonner'

import { Empty, PageHeader, Skeleton } from '../components/ui'
import { api, errorMessage } from '../lib/api'

type Colleague = { id: number; name: string; role: string; department: string | null; same_department: boolean }
type Option = { start: string; end: string; others: number; room: { id: number; name: string; code: string; capacity: number; location_label: string | null } }
type Found = { minutes: number; people: string[]; options: Option[] }
type Booked = { booking: number; status: string; room: string; invited: number }
type Callable = { id: number; name: string; username: string; role: string; is_student: boolean; department: string | null }

const LENGTHS = [15, 30, 45, 60]
const MAX_PEOPLE = 6
const dayLabel = (d: Date) => (isToday(d) ? 'Today' : isTomorrow(d) ? 'Tomorrow' : format(d, 'EEE d MMM'))
const hm = (iso: string) => format(new Date(iso), 'HH:mm')

/**
 * Faculty only. Pick colleagues; the backend reads everyone's timetable and bookings and returns
 * times in the next week when all of you are free and a meeting room is empty. Booking it invites them.
 */
/** Video call mode: pick a student or colleague and ring them. The call itself is browser-to-browser (WebRTC). */
function VideoCall() {
  const nav = useNavigate()
  const [q, setQ] = useState('')
  const [busy, setBusy] = useState<number | null>(null)
  const { data } = useQuery({
    queryKey: ['call-people', q.trim()],
    queryFn: () => api.get<Callable[]>('/calls/people', { params: { q: q.trim() } }).then((r) => r.data),
  })
  const call = async (p: Callable) => {
    setBusy(p.id)
    try {
      const { data: c } = await api.post<{ id: number }>('/calls', { callee: p.id })
      nav(`/call/${c.id}`)
    } catch (e) {
      toast.error(errorMessage(e))
      setBusy(null)
    }
  }
  const students = (data ?? []).filter((p) => p.is_student)
  const staff = (data ?? []).filter((p) => !p.is_student)
  const row = (p: Callable) => (
    <div key={p.id} className="teach-row" style={{ padding: '9px 12px' }}>
      <span className="grow" style={{ minWidth: 0 }}>
        <strong>{p.name}</strong>
        <span className="muted" style={{ fontSize: 12.5 }}> · {p.is_student ? p.username : p.role}{p.department ? ` · ${p.department}` : ''}</span>
      </span>
      <button className="key key-mint key-sm" disabled={busy !== null} onClick={() => call(p)}>
        <VideoCamera weight="bold" /> {busy === p.id ? 'Calling…' : 'Call'}
      </button>
    </div>
  )
  return (
    <section className="glass pad col" style={{ gap: 12 }}>
      <div className="h2">Video call a student or colleague</div>
      <p className="muted" style={{ margin: 0, fontSize: 13 }}>
        They get an incoming-call card on whatever page they're on. Video and audio go straight between the two browsers; the server only connects you.
      </p>
      <input className="input" value={q} onChange={(e) => setQ(e.target.value)} placeholder="Search by name or registration number" />
      {!data && <Skeleton h={160} />}
      {data && !data.length && <p className="muted" style={{ margin: 0, fontSize: 13 }}>Nobody matches that.</p>}
      {students.length > 0 && <div className="eyebrow" style={{ marginTop: 4 }}>Students in your department</div>}
      <div className="col" style={{ gap: 6 }}>{students.map(row)}</div>
      {staff.length > 0 && <div className="eyebrow" style={{ marginTop: 4 }}>Colleagues</div>}
      <div className="col" style={{ gap: 6 }}>{staff.map(row)}</div>
    </section>
  )
}

export default function Meet() {
  const [params, setParams] = useSearchParams()
  const mode = params.get('mode') === 'video' ? 'video' : 'room'
  const qc = useQueryClient()
  const [picked, setPicked] = useState<number[]>([])
  const [minutes, setMinutes] = useState(30)
  const [title, setTitle] = useState('')
  const [filter, setFilter] = useState('')
  const [done, setDone] = useState<Booked | null>(null)

  const { data: people } = useQuery({ queryKey: ['colleagues'], queryFn: () => api.get<Colleague[]>('/teaching/colleagues').then((r) => r.data) })
  const shown = useMemo(() => {
    const q = filter.trim().toLowerCase()
    return (people ?? []).filter((p) => !q || p.name.toLowerCase().includes(q) || (p.department ?? '').toLowerCase().includes(q))
  }, [people, filter])
  const names = (people ?? []).filter((p) => picked.includes(p.id)).map((p) => p.name)

  const find = useQuery({
    queryKey: ['meet', picked.slice().sort().join(','), minutes],
    queryFn: () => api.get<Found>('/teaching/meet', { params: { with: picked.join(','), minutes } }).then((r) => r.data),
    enabled: picked.length > 0,
  })
  const book = useMutation({
    mutationFn: (o: Option) =>
      api.post<Booked>('/teaching/meet', { with: picked, resource: o.room.id, start: o.start, end: o.end, title: title.trim() }).then((r) => r.data),
    onSuccess: (b) => {
      setDone(b)
      toast.success(`${b.room} booked. ${b.invited} ${b.invited === 1 ? 'colleague' : 'colleagues'} invited.`)
      qc.invalidateQueries({ queryKey: ['meet'] })
      qc.invalidateQueries({ queryKey: ['teaching-week'] })
    },
    onError: (e) => toast.error(errorMessage(e)),
  })

  const toggle = (id: number) => {
    setDone(null)
    setPicked((p) => (p.includes(id) ? p.filter((x) => x !== id) : p.length >= MAX_PEOPLE ? p : [...p, id]))
  }

  return (
    <div className="page">
      <PageHeader
        eyebrow="Meet"
        title={<>Find a time to <em>meet</em></>}
        sub={mode === 'video'
          ? 'Start a video call with a student or a colleague, right in the browser.'
          : "Pick colleagues. We check everyone's timetable and bookings for the next week and find times you're all free, with an empty meeting room. Book it and they're invited."}
      />
      <div className="row wrap" style={{ gap: 8, marginBottom: 16 }} role="tablist" aria-label="How to meet">
        <button role="tab" aria-selected={mode === 'room'} className={`chip ${mode === 'room' ? 'on' : ''}`} onClick={() => setParams({})}>
          <Handshake /> In person
        </button>
        <button role="tab" aria-selected={mode === 'video'} className={`chip ${mode === 'video' ? 'on' : ''}`} onClick={() => setParams({ mode: 'video' })}>
          <VideoCamera /> Video call
        </button>
      </div>
      {mode === 'video' ? <VideoCall /> : (
      <div className="teach-layout">
        <section className="glass pad col" style={{ gap: 12 }}>
          <div className="spread">
            <div className="h2">Who's coming?</div>
            {picked.length > 0 && <span className="tag">{picked.length} picked</span>}
          </div>
          <input className="input" value={filter} onChange={(e) => setFilter(e.target.value)} placeholder="Search by name or department, e.g. CSE" />
          {!people && <Skeleton h={160} />}
          <div className="col" style={{ gap: 6, maxHeight: 360, overflow: 'auto' }}>
            {shown.map((p) => {
              const on = picked.includes(p.id)
              return (
                <button
                  key={p.id}
                  type="button"
                  className={`teach-row ${on ? 'on' : ''}`}
                  style={{ textAlign: 'left', border: on ? '1px solid var(--brand)' : '1px solid transparent', cursor: 'pointer', padding: '9px 12px' }}
                  aria-pressed={on}
                  onClick={() => toggle(p.id)}
                >
                  <span className="grow" style={{ minWidth: 0 }}>
                    <strong>{p.name}</strong>
                    <span className="muted" style={{ fontSize: 12.5 }}> · {p.role}{p.department ? ` · ${p.department}` : ''}</span>
                  </span>
                  {on && <Check weight="bold" color="var(--brand)" />}
                </button>
              )
            })}
            {people && !shown.length && <p className="muted" style={{ margin: 0, fontSize: 13 }}>Nobody matches that.</p>}
          </div>
          {picked.length >= MAX_PEOPLE && <p className="muted" style={{ margin: 0, fontSize: 12.5 }}>Up to {MAX_PEOPLE} colleagues per meeting.</p>}
        </section>

        <section className="glass pad col" style={{ gap: 14 }}>
          <div className="h2">When everyone's free</div>
          <div className="row wrap" style={{ gap: 8 }} role="group" aria-label="Length">
            {LENGTHS.map((m) => (
              <button key={m} type="button" className={`chip ${minutes === m ? 'on' : ''}`} onClick={() => setMinutes(m)}>{m} min</button>
            ))}
          </div>
          <input className="input" value={title} onChange={(e) => setTitle(e.target.value)} maxLength={120} placeholder={names.length ? `Title (optional), default: Meeting with ${names[0]}${names.length > 1 ? ' and others' : ''}` : 'Title (optional), e.g. Syllabus review'} />

          {!picked.length && <Empty title="Pick who's coming.">Choose one or more colleagues on the left.</Empty>}
          {picked.length > 0 && find.isFetching && !find.data && <Skeleton h={160} />}
          {find.data && !find.data.options.length && (
            <Empty title="No time works for everyone.">Try a shorter meeting or fewer people.</Empty>
          )}
          {done && (
            <div className="teach-row" style={{ border: '1px solid var(--ok)' }}>
              <CalendarCheck size={20} color="var(--ok)" weight="duotone" />
              <span className="grow">
                <strong>{done.room}</strong> is {done.status === 'confirmed' ? 'booked' : 'waiting for approval'}, and {done.invited} {done.invited === 1 ? 'colleague was' : 'colleagues were'} invited.
              </span>
              <Link className="key key-ghost key-sm" to={`/bookings/${done.booking}`}>Open pass</Link>
            </div>
          )}
          <div className="col" style={{ gap: 8 }}>
            {picked.length > 0 && find.data?.options.map((o) => (
              <div key={o.start} className="teach-row">
                <div className="teach-when">
                  <strong>{dayLabel(new Date(o.start))}</strong>
                  <span className="mono">{hm(o.start)}–{hm(o.end)}</span>
                </div>
                <div className="grow" style={{ minWidth: 0 }}>
                  <div><strong>{o.room.name}</strong> <span className="muted" style={{ fontSize: 12.5 }}><UsersThree size={13} /> {o.room.capacity}</span></div>
                  <div className="muted truncate" style={{ fontSize: 12.5 }}><MapPin size={13} /> {o.room.location_label}</div>
                </div>
                <button className="key key-amber key-sm" disabled={book.isPending} onClick={() => book.mutate(o)}>
                  <Handshake weight="bold" /> Book &amp; invite
                </button>
              </div>
            ))}
          </div>
        </section>
      </div>
      )}
    </div>
  )
}
