from django.conf import settings
from django.db import models


class Notification(models.Model):
    class Kind(models.TextChoices):
        CONFIRMED = "confirmed", "Booking confirmed"
        APPROVAL_REQUIRED = "approval_required", "Approval required"
        APPROVED = "approved", "Approved"
        REJECTED = "rejected", "Rejected"
        REMINDER = "reminder", "Reminder"
        CHECKIN_REQUIRED = "checkin_required", "Check-in required"
        RELEASED = "released", "Auto-released"
        MAINTENANCE = "maintenance", "Maintenance scheduled"
        UNAVAILABLE = "unavailable", "Resource unavailable"
        RESTRICTED = "restricted", "Booking restricted"
        STOCK = "stock", "Low stock"
        INFO = "info", "Info"

    user = models.ForeignKey(settings.AUTH_USER_MODEL, on_delete=models.CASCADE, related_name="notifications")
    kind = models.CharField(max_length=20, choices=Kind.choices, default=Kind.INFO)
    title = models.CharField(max_length=160)
    body = models.TextField(blank=True)
    link = models.CharField(max_length=200, blank=True)
    booking = models.ForeignKey("bookings.Booking", null=True, blank=True, on_delete=models.CASCADE)
    read_at = models.DateTimeField(null=True, blank=True)
    created_at = models.DateTimeField(auto_now_add=True)

    class Meta:
        ordering = ["-created_at"]


class Call(models.Model):
    """A one-to-one video call. Started by teaching staff; the browsers talk directly over WebRTC."""

    class Status(models.TextChoices):
        RINGING = "ringing", "Ringing"
        ACTIVE = "active", "In call"
        DECLINED = "declined", "Declined"
        MISSED = "missed", "Missed"
        ENDED = "ended", "Ended"

    caller = models.ForeignKey(settings.AUTH_USER_MODEL, on_delete=models.CASCADE, related_name="calls_made")
    callee = models.ForeignKey(settings.AUTH_USER_MODEL, on_delete=models.CASCADE, related_name="calls_received")
    status = models.CharField(max_length=10, choices=Status.choices, default=Status.RINGING)
    created_at = models.DateTimeField(auto_now_add=True)
    answered_at = models.DateTimeField(null=True, blank=True)
    ended_at = models.DateTimeField(null=True, blank=True)

    class Meta:
        ordering = ["-created_at"]
        indexes = [models.Index(fields=["callee", "status"])]


class CallSignal(models.Model):
    """
    WebRTC signalling: the offer, the answer and network candidates, passed between the two browsers.
    Django only relays these small messages; the audio and video never touch the server.
    """

    class Kind(models.TextChoices):
        OFFER = "offer", "Offer"
        ANSWER = "answer", "Answer"
        ICE = "ice", "Network candidate"

    call = models.ForeignKey(Call, on_delete=models.CASCADE, related_name="signals")
    sender = models.ForeignKey(settings.AUTH_USER_MODEL, on_delete=models.CASCADE, related_name="+")
    kind = models.CharField(max_length=8, choices=Kind.choices)
    payload = models.JSONField()
    created_at = models.DateTimeField(auto_now_add=True)

    class Meta:
        ordering = ["id"]
