"""Video calls: who may call whom, ringing → answer → end, and relaying WebRTC signals."""
from datetime import timedelta

from django.utils import timezone
from rest_framework.test import APITestCase

from apps.accounts.models import Role
from apps.bookings.tests.factories import make_campus, make_user

from .models import Call, Notification


class CallTest(APITestCase):
    def setUp(self):
        self.dept, _, _, _ = make_campus()
        self.prof = make_user("prof", Role.FACULTY, self.dept)
        self.stu = make_user("stu", Role.STUDENT, self.dept)
        self.client.force_authenticate(self.prof)

    def ring(self):
        r = self.client.post("/api/calls", {"callee": self.stu.id}, format="json")
        self.assertEqual(r.status_code, 201, r.data)
        return r.data["id"]

    def test_teacher_sees_own_department_students(self):
        make_user("far", Role.STUDENT)  # no department: not listed
        ids = [p["id"] for p in self.client.get("/api/calls/people").data]
        self.assertIn(self.stu.id, ids)
        self.assertEqual(len([p for p in self.client.get("/api/calls/people").data if p["is_student"]]), 1)

    def test_ringing_shows_up_for_the_student_with_a_notification(self):
        cid = self.ring()
        self.assertTrue(Notification.objects.filter(user=self.stu, link=f"/call/{cid}").exists())
        self.client.force_authenticate(self.stu)
        self.assertEqual([c["id"] for c in self.client.get("/api/calls/incoming").data], [cid])

    def test_answer_then_exchange_signals_then_end(self):
        cid = self.ring()
        self.client.post(f"/api/calls/{cid}/signals", {"kind": "offer", "payload": {"sdp": "x", "type": "offer"}}, format="json")
        self.client.force_authenticate(self.stu)
        self.assertEqual(self.client.post(f"/api/calls/{cid}/answer").data["status"], "active")
        got = self.client.get(f"/api/calls/{cid}/signals", {"after": 0}).data
        self.assertEqual([s["kind"] for s in got["signals"]], ["offer"])
        self.client.post(f"/api/calls/{cid}/signals", {"kind": "answer", "payload": {"sdp": "y", "type": "answer"}}, format="json")
        # Each side only gets the other side's messages.
        self.assertEqual(self.client.get(f"/api/calls/{cid}/signals", {"after": 0}).data["signals"][0]["kind"], "offer")
        self.client.force_authenticate(self.prof)
        self.assertEqual([s["kind"] for s in self.client.get(f"/api/calls/{cid}/signals").data["signals"]], ["answer"])
        self.assertEqual(self.client.post(f"/api/calls/{cid}/end").data["status"], "ended")

    def test_students_cannot_start_calls(self):
        self.client.force_authenticate(self.stu)
        self.assertEqual(self.client.post("/api/calls", {"callee": self.prof.id}, format="json").status_code, 403)

    def test_only_the_callee_can_answer(self):
        cid = self.ring()
        self.assertEqual(self.client.post(f"/api/calls/{cid}/answer").status_code, 403)

    def test_outsiders_cannot_see_the_call(self):
        cid = self.ring()
        self.client.force_authenticate(make_user("nosy", Role.STUDENT, self.dept))
        self.assertEqual(self.client.get(f"/api/calls/{cid}").status_code, 404)
        self.assertEqual(self.client.get(f"/api/calls/{cid}/signals").status_code, 404)

    def test_unanswered_call_becomes_missed(self):
        cid = self.ring()
        Call.objects.filter(pk=cid).update(created_at=timezone.now() - timedelta(minutes=2))
        self.client.force_authenticate(self.stu)
        self.assertEqual(self.client.get("/api/calls/incoming").data, [])
        self.assertEqual(Call.objects.get(pk=cid).status, "missed")
