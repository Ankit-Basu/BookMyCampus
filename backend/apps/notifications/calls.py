"""
Video calls. A teacher calls a student or a colleague; the other person accepts in their browser and
the two browsers connect directly with WebRTC. Django's part is small: who may call whom, the call's
state (ringing, in call, ended), and relaying the WebRTC set-up messages between the two sides.
"""
from datetime import timedelta

from django.db.models import Q
from django.shortcuts import get_object_or_404
from django.utils import timezone
from rest_framework.decorators import api_view, permission_classes
from rest_framework.permissions import IsAuthenticated
from rest_framework.response import Response

from apps.accounts.models import Role, User
from apps.bookings.exceptions import BookingError

from .models import Call, CallSignal, Notification
from .services import notify

RING_SECONDS = 45
MAX_SIGNALS_PER_CALL = 400
TEACHING = [Role.FACULTY, Role.DEPT_HEAD]


def _name(u):
    return u.get_full_name() or u.username


def _expire_ringing(qs):
    """Unanswered calls older than RING_SECONDS become missed (checked lazily, no background job)."""
    qs.filter(status=Call.Status.RINGING, created_at__lt=timezone.now() - timedelta(seconds=RING_SECONDS)).update(
        status=Call.Status.MISSED, ended_at=timezone.now()
    )


def _call_json(c, me):
    other = c.callee if c.caller_id == me.pk else c.caller
    return {
        "id": c.id, "status": c.status, "status_label": c.get_status_display(),
        "role": "caller" if c.caller_id == me.pk else "callee",
        "other": {"id": other.id, "name": _name(other), "role": other.get_role_display()},
        "created_at": c.created_at, "answered_at": c.answered_at, "ended_at": c.ended_at,
    }


def _my_call(request, pk):
    c = get_object_or_404(Call.objects.select_related("caller", "callee"), pk=pk)
    if request.user.pk not in (c.caller_id, c.callee_id):
        raise BookingError("not_found", "No such call.", http_status=404)
    _expire_ringing(Call.objects.filter(pk=c.pk))
    c.refresh_from_db()
    return c


@api_view(["GET"])
@permission_classes([IsAuthenticated])
def people(request):
    """Who a teacher can call: students in their department, then other teaching staff. ?q= filters."""
    me = request.user
    if not me.can_book_recurring:
        raise BookingError("staff_only", "Only teaching staff can start video calls.", http_status=403)
    q = str(request.query_params.get("q", "")).strip()
    qs = User.objects.filter(is_active=True).exclude(pk=me.pk).select_related("department")
    qs = qs.filter(Q(role=Role.STUDENT, department=me.department) | Q(role__in=TEACHING))
    if q:
        qs = qs.filter(Q(first_name__icontains=q) | Q(last_name__icontains=q) | Q(username__icontains=q))
    rows = sorted(qs[:200], key=lambda u: (u.role != Role.STUDENT, _name(u)))[:60]
    return Response([
        {"id": u.id, "name": _name(u), "username": u.username, "role": u.get_role_display(),
         "is_student": u.role == Role.STUDENT, "department": u.department.code if u.department else None}
        for u in rows
    ])


@api_view(["POST"])
@permission_classes([IsAuthenticated])
def start(request):
    """Ring someone. Their screen shows an incoming-call card and their bell gets a notification."""
    me = request.user
    if not me.can_book_recurring:
        raise BookingError("staff_only", "Only teaching staff can start video calls.", http_status=403)
    callee = User.objects.filter(pk=request.data.get("callee"), is_active=True).exclude(pk=me.pk).first()
    if callee is None or not (callee.role in TEACHING or (callee.role == Role.STUDENT and callee.department_id == me.department_id)):
        raise BookingError("bad_callee", "Pick someone from the list.")
    # One live call at a time: ringing again replaces your previous unanswered call.
    Call.objects.filter(caller=me, status=Call.Status.RINGING).update(status=Call.Status.MISSED, ended_at=timezone.now())
    c = Call.objects.create(caller=me, callee=callee)
    notify(callee, Notification.Kind.INFO, f"Video call from {_name(me)}", "Open to join the call.", link=f"/call/{c.id}", email=False)
    return Response(_call_json(c, me), status=201)


@api_view(["GET"])
@permission_classes([IsAuthenticated])
def incoming(request):
    """Calls ringing for me right now (the app checks this every few seconds)."""
    qs = Call.objects.filter(callee=request.user)
    _expire_ringing(qs)
    return Response([_call_json(c, request.user) for c in qs.filter(status=Call.Status.RINGING).select_related("caller", "callee")[:3]])


@api_view(["GET"])
@permission_classes([IsAuthenticated])
def detail(request, pk):
    return Response(_call_json(_my_call(request, pk), request.user))


@api_view(["POST"])
@permission_classes([IsAuthenticated])
def act(request, pk, action):
    """answer / decline (callee), end (either side)."""
    c = _my_call(request, pk)
    me = request.user
    now = timezone.now()
    if action in ("answer", "decline"):
        if c.callee_id != me.pk:
            raise BookingError("forbidden", "Only the person being called can do that.", http_status=403)
        if action == "answer" and c.status == Call.Status.ACTIVE:
            return Response(_call_json(c, me))  # answering twice (double click, page reload) is fine
        if c.status != Call.Status.RINGING:
            raise BookingError("not_ringing", f"This call is {c.get_status_display().lower()}.", http_status=409)
        if action == "answer":
            c.status, c.answered_at = Call.Status.ACTIVE, now
        else:
            c.status, c.ended_at = Call.Status.DECLINED, now
    elif action == "end":
        if c.status in (Call.Status.RINGING, Call.Status.ACTIVE):
            c.status = Call.Status.ENDED if c.status == Call.Status.ACTIVE else Call.Status.MISSED
            c.ended_at = now
    else:
        raise BookingError("bad_action", "Unknown call action.", http_status=404)
    c.save(update_fields=["status", "answered_at", "ended_at"])
    return Response(_call_json(c, me))


@api_view(["GET", "POST"])
@permission_classes([IsAuthenticated])
def signals(request, pk):
    """
    POST {kind, payload}: send an offer, answer or network candidate to the other side.
    GET ?after=<id>: the other side's messages after that id, plus the call's status.
    """
    c = _my_call(request, pk)
    me = request.user
    if request.method == "POST":
        kind = request.data.get("kind")
        if kind not in CallSignal.Kind.values:
            raise BookingError("bad_signal", "Unknown signal.")
        if c.status not in (Call.Status.RINGING, Call.Status.ACTIVE):
            raise BookingError("call_over", "This call has ended.", http_status=409)
        if c.signals.count() >= MAX_SIGNALS_PER_CALL:
            raise BookingError("too_many_requests", "Too many signals for one call.", http_status=429)
        s = CallSignal.objects.create(call=c, sender=me, kind=kind, payload=request.data.get("payload") or {})
        return Response({"id": s.id}, status=201)
    try:
        after = int(request.query_params.get("after", 0))
    except ValueError:
        after = 0
    rows = c.signals.filter(id__gt=after).exclude(sender=me)
    return Response({"status": c.status, "signals": [{"id": s.id, "kind": s.kind, "payload": s.payload} for s in rows]})
