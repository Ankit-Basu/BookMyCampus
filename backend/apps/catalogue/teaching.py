"""
Faculty tools: their teaching week, and finding a make-up class slot that suits the section, the
teacher and a free classroom all at once.
"""
from datetime import datetime, time, timedelta

from django.utils import timezone
from rest_framework.decorators import api_view, permission_classes
from rest_framework.permissions import IsAuthenticated
from rest_framework.response import Response

from apps.accounts.models import DepartmentNotice, Role, User
from apps.bookings.exceptions import BookingError
from apps.bookings.models import Booking, BookingSlot
from apps.notifications.models import Notification
from apps.notifications.services import notify
from apps.rules.services import blackouts_for, merge, open_windows, rules_for, subtract
from apps.timetable.models import TimetableEntry

from .models import Resource, TeacherRequest

HORIZON_DAYS = 7
NOTICES_PER_DAY = 5
STEP = timedelta(minutes=30)
PER_DAY = 3
MAX_OPTIONS = 12


def _staff_only(user):
    if not user.can_book_recurring:
        raise BookingError("staff_only", "This is for teaching staff.", http_status=403)


def _current_entries():
    return TimetableEntry.objects.filter(version__is_current=True).select_related("resource__location", "version")


def _mine(entries, user):
    """Timetable rows taught by this user. The timetable names teachers, e.g. "Dr. Meera Iyer"."""
    name = user.get_full_name().strip()
    return entries.filter(faculty_name__icontains=name) if name else entries.none()


def _occurrences(entries, first, last):
    """Each weekly timetable row as dated (start, end, entry) between two local dates."""
    tz = timezone.get_current_timezone()
    out = []
    day = first
    while day <= last:
        for e in entries:
            if e.weekday == day.weekday() and e.version.term_start <= day <= e.version.term_end:
                out.append((
                    timezone.make_aware(datetime.combine(day, e.start_time), tz),
                    timezone.make_aware(datetime.combine(day, e.end_time), tz),
                    e,
                ))
        day += timedelta(days=1)
    return out


@api_view(["GET"])
@permission_classes([IsAuthenticated])
def teaching_week(request):
    """The next seven days for a teacher: timetabled classes and their own bookings, in time order."""
    user = request.user
    _staff_only(user)
    today = timezone.localdate()
    last = today + timedelta(days=HORIZON_DAYS - 1)
    entries = list(_mine(_current_entries(), user))
    items = [
        {"kind": "class", "start": s, "end": e, "title": f"{x.course_code} · {x.section}" if x.section else x.course_code,
         "subtitle": x.course_name, "section": x.section, "room": {"id": x.resource_id, "name": x.resource.name}}
        for s, e, x in _occurrences(entries, today, last)
    ]
    tz = timezone.get_current_timezone()
    lo = timezone.make_aware(datetime.combine(today, time(0)), tz)
    for b in Booking.objects.filter(user=user, status__in=Booking.ACTIVE, period__overlap=(lo, lo + timedelta(days=HORIZON_DAYS))).select_related("resource"):
        items.append({"kind": "booking", "start": b.start, "end": b.end, "title": b.title, "subtitle": b.get_status_display(),
                      "section": b.on_behalf_of, "room": {"id": b.resource_id, "name": b.resource.name}, "booking": b.id})
    items.sort(key=lambda i: i["start"])
    mine = sorted({x.section for x in entries if x.section})
    every = sorted(set(_current_entries().exclude(section="").values_list("section", flat=True)))
    return Response({"items": items, "my_sections": mine, "all_sections": every, "matched_timetable": bool(entries),
                     "stats": week_stats(user, items)})


def week_stats(user, items):
    """The numbers at the top of the Teaching tab, for the same seven days as My week."""
    classes = [i for i in items if i["kind"] == "class"]
    bookings = [i for i in items if i["kind"] == "booking"]
    minutes = sum((i["end"] - i["start"]).total_seconds() / 60 for i in classes)
    return {
        "classes": len(classes),
        "teaching_hours": round(minutes / 60, 1),
        "bookings": len(bookings),
        "makeups": sum(1 for i in bookings if i["section"]),
        "requests_waiting": TeacherRequest.objects.filter(
            teacher=user, status=TeacherRequest.Status.PENDING, start__gt=timezone.now()
        ).count(),
    }


def _notice_json(n):
    return {"id": n.id, "title": n.title, "body": n.body, "recipients": n.recipients, "created_at": n.created_at}


@api_view(["GET", "POST"])
@permission_classes([IsAuthenticated])
def student_notices(request):
    """
    A teacher messaging the students of their department, e.g. "K22B: quiz moved to Friday".
    GET lists what this teacher has sent; POST sends one. Each student gets it in their bell.
    """
    user = request.user
    _staff_only(user)
    if request.method == "GET":
        return Response([_notice_json(n) for n in DepartmentNotice.objects.filter(author=user)[:10]])

    dept = user.department
    if dept is None:
        raise BookingError("no_department", "Your account isn't in a department, so there are no students to message.")
    title = str(request.data.get("title", "")).strip()[:100]
    body = str(request.data.get("body", "")).strip()[:500]
    section = str(request.data.get("section", "")).strip()[:12]
    if not title:
        raise BookingError("no_title", "Give the message a title.")
    if DepartmentNotice.objects.filter(author=user, created_at__gte=timezone.now() - timedelta(days=1)).count() >= NOTICES_PER_DAY:
        raise BookingError("too_many_requests", f"You've sent {NOTICES_PER_DAY} messages in the last day.", http_status=429)
    if section:
        title = f"{section}: {title}"

    students = list(User.objects.filter(department=dept, role=Role.STUDENT, is_active=True))
    sender = user.get_full_name() or user.username
    for s in students:
        notify(s, Notification.Kind.INFO, title, f"{body} — {sender}" if body else f"From {sender}", email=False)
    n = DepartmentNotice.objects.create(department=dept, author=user, audience=DepartmentNotice.Audience.STUDENTS,
                                        title=title, body=body, recipients=len(students))
    return Response(_notice_json(n), status=201)


def find_makeup_slots(user, section, minutes, size, now=None):
    """
    Times in the next week when the section has no class, the teacher is free, and a classroom big
    enough is open and empty. Spread out over the days, smallest fitting room first.
    """
    now = now or timezone.now()
    tz = timezone.get_current_timezone()
    first = timezone.localdate(now)
    last = first + timedelta(days=HORIZON_DAYS)
    lo = timezone.make_aware(datetime.combine(first, time(0)), tz)
    hi = lo + timedelta(days=HORIZON_DAYS + 1)
    length = timedelta(minutes=minutes)

    current = _current_entries()
    section_busy = [(s, e) for s, e, _ in _occurrences(current.filter(section__iexact=section), first, last)]
    section_busy += [(b.start, b.end) for b in Booking.objects.filter(on_behalf_of__iexact=section, status__in=Booking.ACTIVE, period__overlap=(lo, hi))]
    blocked = merge(section_busy + _person_busy(user, current, first, last, lo, hi))

    rooms = list(
        Resource.objects.filter(type__name="Classroom", status=Resource.Status.ACTIVE, capacity__gte=size)
        .select_related("type", "location").order_by("capacity", "name")
    )
    return _pick_slots(rooms, blocked, length, now + timedelta(hours=1), first, last, lo, hi)


def _person_busy(user, current, first, last, lo, hi):
    """When a teacher is taken: their timetabled classes plus their own live bookings."""
    busy = [(s, e) for s, e, _ in _occurrences(_mine(current, user), first, last)]
    busy += [(b.start, b.end) for b in Booking.objects.filter(user=user, status__in=Booking.ACTIVE, period__overlap=(lo, hi))]
    return busy


def _pick_slots(rooms, blocked, length, earliest, first, last, lo, hi, hours=None):
    """
    Walk the week in 30-minute steps and keep times that avoid `blocked` and have one of `rooms`
    open and empty. At most three a day, 90 minutes apart, smallest fitting room first.
    `hours` = (first, last) local hour a slot may start and end in, e.g. (9, 18) for meetings.
    """
    taken = {}
    for s in BookingSlot.objects.filter(resource__in=rooms, period__overlap=(lo, hi)).only("resource_id", "period"):
        taken.setdefault(s.resource_id, []).append((s.period.lower, s.period.upper))
    free = {
        r.id: subtract(open_windows(r, first, last + timedelta(days=1), rules_for(r)),
                       taken.get(r.id, []) + [(b.period.lower, b.period.upper) for b in blackouts_for(r, lo, hi)])
        for r in rooms
    }

    def fits(intervals, s, e):
        return any(a <= s and e <= b for a, b in intervals)

    def clashes(s, e):
        return any(a < e and s < b for a, b in blocked)

    options, per_day, last_pick = [], {}, {}
    cursor = lo + timedelta(hours=8)
    while cursor + length <= hi and len(options) < MAX_OPTIONS:
        s, e = cursor, cursor + length
        day = timezone.localtime(s).date()
        cursor += STEP
        if s < earliest or per_day.get(day, 0) >= PER_DAY or clashes(s, e):
            continue
        if hours and not (time(hours[0]) <= timezone.localtime(s).time() and timezone.localtime(e).time() <= time(hours[1])
                          and timezone.localtime(e).date() == day):
            continue
        # Spread the suggestions out: at least 90 minutes apart on the same day.
        if day in last_pick and s - last_pick[day] < timedelta(minutes=90):
            continue
        fitting = [r for r in rooms if fits(free[r.id], s, e)]
        if not fitting:
            continue
        r = fitting[0]
        options.append({
            "start": s, "end": e, "others": len(fitting) - 1,
            "room": {"id": r.id, "name": r.name, "code": r.code, "capacity": r.capacity,
                     "location_label": str(r.location) if r.location else None},
        })
        per_day[day] = per_day.get(day, 0) + 1
        last_pick[day] = s
    return options


@api_view(["GET"])
@permission_classes([IsAuthenticated])
def makeup_slots(request):
    _staff_only(request.user)
    section = str(request.query_params.get("section", "")).strip()
    if not section:
        raise BookingError("no_section", "Pick the section the make-up class is for.")
    try:
        minutes = min(max(int(request.query_params.get("minutes", 50)), 30), 180)
        size = min(max(int(request.query_params.get("size", 40)), 1), 500)
    except ValueError:
        raise BookingError("bad_number", "Length and class size must be numbers.")
    return Response({"section": section, "minutes": minutes, "size": size,
                     "options": find_makeup_slots(request.user, section, minutes, size)})


MEET_MAX_PEOPLE = 6
MEET_HOURS = (9, 18)  # working day: no 08:00 or 21:30 staff meetings


def _teaching_staff():
    return User.objects.filter(role__in=[Role.FACULTY, Role.DEPT_HEAD], is_active=True).select_related("department")


@api_view(["GET"])
@permission_classes([IsAuthenticated])
def colleagues(request):
    """Other teaching staff to meet with, your own department first."""
    user = request.user
    _staff_only(user)
    people = sorted(
        _teaching_staff().exclude(pk=user.pk),
        key=lambda u: (u.department_id != user.department_id, u.get_full_name() or u.username),
    )
    return Response([
        {"id": u.id, "name": u.get_full_name() or u.username, "role": u.get_role_display(),
         "department": u.department.code if u.department else None, "same_department": u.department_id == user.department_id}
        for u in people
    ])


def _invitees(user, raw):
    try:
        ids = {int(x) for x in (raw if isinstance(raw, list) else str(raw).split(",")) if str(x).strip()}
    except ValueError:
        raise BookingError("bad_people", "Pick colleagues from the list.")
    ids.discard(user.pk)
    if not ids:
        raise BookingError("no_people", "Pick at least one colleague to meet.")
    if len(ids) > MEET_MAX_PEOPLE:
        raise BookingError("too_many_people", f"Pick up to {MEET_MAX_PEOPLE} colleagues.")
    people = list(_teaching_staff().filter(pk__in=ids))
    if len(people) != len(ids):
        raise BookingError("bad_people", "Pick colleagues from the list.")
    return people


def find_meeting_slots(user, people, minutes, now=None):
    """Times in the next week when everyone is free (classes and bookings) and a meeting room is empty."""
    now = now or timezone.now()
    tz = timezone.get_current_timezone()
    first = timezone.localdate(now)
    last = first + timedelta(days=HORIZON_DAYS)
    lo = timezone.make_aware(datetime.combine(first, time(0)), tz)
    hi = lo + timedelta(days=HORIZON_DAYS + 1)
    current = _current_entries()
    busy = []
    for person in [user, *people]:
        busy += _person_busy(person, current, first, last, lo, hi)
    rooms = list(
        Resource.objects.filter(type__name="Meeting Room", status=Resource.Status.ACTIVE, capacity__gte=len(people) + 1)
        .select_related("type", "location").order_by("capacity", "name")
    )
    return _pick_slots(rooms, merge(busy), timedelta(minutes=minutes), now + timedelta(minutes=30), first, last, lo, hi,
                       hours=MEET_HOURS)


@api_view(["GET", "POST"])
@permission_classes([IsAuthenticated])
def meet(request):
    """
    GET  ?with=3,7&minutes=30   common free times with those colleagues, each with an empty meeting room
    POST {with, resource, start, end, title}   book the room and send each colleague an invite
    """
    from apps.bookings import services

    user = request.user
    _staff_only(user)
    if request.method == "GET":
        people = _invitees(user, request.query_params.get("with", ""))
        try:
            minutes = min(max(int(request.query_params.get("minutes", 30)), 15), 120)
        except ValueError:
            raise BookingError("bad_number", "Length must be a number of minutes.")
        return Response({"minutes": minutes, "people": [p.get_full_name() or p.username for p in people],
                         "options": find_meeting_slots(user, people, minutes)})

    people = _invitees(user, request.data.get("with", []))
    room = Resource.objects.filter(pk=request.data.get("resource"), type__name="Meeting Room").first()
    if room is None:
        raise BookingError("bad_room", "Pick one of the suggested meeting rooms.")
    from django.utils.dateparse import parse_datetime

    start, end = parse_datetime(str(request.data.get("start", ""))), parse_datetime(str(request.data.get("end", "")))
    if not start or not end or end <= start:
        raise BookingError("bad_time", "Pick one of the suggested times.")
    names = ", ".join(p.get_full_name() or p.username for p in people)
    title = str(request.data.get("title", "")).strip()[:120] or f"Meeting with {names}"[:120]
    booking = services.create_booking(user, room, start, end, title=title, attendees=len(people) + 1)
    sender = user.get_full_name() or user.username
    when = f"{timezone.localtime(start):%a %d %b, %H:%M}–{timezone.localtime(end):%H:%M}"
    for p in people:
        notify(p, Notification.Kind.INFO, f"Meeting: {title}", f"{sender} booked {room.name} for {when}.", email=False,
               link=f"/resources/{room.id}")
    return Response({"booking": booking.id, "status": booking.status, "room": room.name, "invited": len(people)}, status=201)
