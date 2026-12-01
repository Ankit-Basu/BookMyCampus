from django.contrib import admin

from .models import Call, CallSignal, Notification

for m in (Notification, Call, CallSignal):
    admin.site.register(m)
