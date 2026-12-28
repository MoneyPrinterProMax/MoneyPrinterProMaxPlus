"""Tests for detached action_jobs and pure-Python VAPID Web Push (RFC 8291/8292)."""

from __future__ import annotations

import base64
import struct
import time
from pathlib import Path
from typing import Any

import jwt
import pytest
from cryptography.hazmat.primitives import hashes, serialization
from cryptography.hazmat.primitives.asymmetric import ec
from cryptography.hazmat.primitives.ciphers.aead import AESGCM
from cryptography.hazmat.primitives.kdf.hkdf import HKDF
from fastapi.testclient import TestClient

from app import paths
from studio.backend import db, db_state, job_runner, project_store, timeline_store, web_push
from studio.backend.errors import StudioHttpError
from studio.backend.routers import jobs as jobs_router
from studio.backend.server import create_studio_app

SESSION_TOKEN = "jobs-push-test-token"
HEADERS = {"x-studio-token": SESSION_TOKEN}


def _b64u(raw: bytes) -> str:
    return base64.urlsafe_b64encode(raw).rstrip(b"=").decode("ascii")


def _generate_ua_subscription() -> tuple[ec.EllipticCurvePrivateKey, str, str]:
    ua_priv = ec.generate_private_key(ec.SECP256R1())
    ua_pub = ua_priv.public_key().public_bytes(
        serialization.Encoding.X962,
        serialization.PublicFormat.UncompressedPoint,
    )
    auth = b"0123456789abcdef"
    return ua_priv, _b64u(ua_pub), _b64u(auth)


def _decrypt_rfc8291(
    ciphertext_body: bytes,
    ua_priv: ec.EllipticCurvePrivateKey,
    ua_pub_b64u: str,
    auth_b64u: str,
) -> bytes:
    salt = ciphertext_body[:16]
    rs, idlen = struct.unpack("!IB", ciphertext_body[16:21])
    assert rs == 4096
    as_pub_bytes = ciphertext_body[21 : 21 + idlen]
    encrypted = ciphertext_body[21 + idlen :]

    ua_pub_bytes = base64.urlsafe_b64decode(ua_pub_b64u + "=" * ((4 - len(ua_pub_b64u) % 4) % 4))
    auth_bytes = base64.urlsafe_b64decode(auth_b64u + "=" * ((4 - len(auth_b64u) % 4) % 4))
    as_pub = ec.EllipticCurvePublicKey.from_encoded_point(ec.SECP256R1(), as_pub_bytes)
    ecdh = ua_priv.exchange(ec.ECDH(), as_pub)
    ikm = HKDF(
        algorithm=hashes.SHA256(),
        length=32,
        salt=auth_bytes,
        info=b"WebPush: info\x00" + ua_pub_bytes + as_pub_bytes,
    ).derive(ecdh)
    cek = HKDF(
        algorithm=hashes.SHA256(),
        length=16,
        salt=salt,
        info=b"Content-Encoding: aes128gcm\x00",
    ).derive(ikm)
    nonce = HKDF(
        algorithm=hashes.SHA256(),
        length=12,
        salt=salt,
        info=b"Content-Encoding: nonce\x00",
    ).derive(ikm)
    padded = AESGCM(cek).decrypt(nonce, encrypted, None)
    assert padded.endswith(b"\x02")
    return padded[:-1]


@pytest.fixture()
def isolated_app(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> TestClient:
    monkeypatch.setattr(paths, "storage_root", lambda: tmp_path / "storage")
    monkeypatch.delenv("STUDIO_DB_PATH", raising=False)
    monkeypatch.delenv("STUDIO_VAPID_PUBLIC_KEY", raising=False)
    monkeypatch.delenv("STUDIO_VAPID_PRIVATE_KEY", raising=False)
    db.reset_db_cache()
    db.ensure_schema()
    db_state.install_sqlite_state()
    return TestClient(create_studio_app(session_token=SESSION_TOKEN))


def test_web_push_crypto_roundtrip_vapid_and_410_pruning(
    isolated_app: TestClient, monkeypatch: pytest.MonkeyPatch
) -> None:
    _ = isolated_app
    # Public IP DNS stub so SSRF check passes without live internet.
    monkeypatch.setattr(
        web_push.socket,
        "getaddrinfo",
        lambda host, port, type=0: [(2, 1, 6, "", ("142.250.190.46", port))],
    )

    ua_priv, p256dh, auth = _generate_ua_subscription()
    endpoint = "https://fcm.googleapis.com/fcm/send/test-sub-1"

    # Reject non-HTTPS / loopback / private endpoints.
    for bad_ep in (
        "http://fcm.googleapis.com/fcm/send/1",
        "https://127.0.0.1/push",
        "https://10.0.0.5/push",
        "https://localhost/push",
    ):
        with pytest.raises(StudioHttpError) as exc_info:
            web_push.validate_push_endpoint(bad_ep)
        assert exc_info.value.status_code == 400

    web_push.upsert_subscription(endpoint=endpoint, p256dh=p256dh, auth=auth, user_agent="pytest")
    pub_b64 = web_push.get_vapid_public_key_b64url()
    assert web_push.get_vapid_public_key_b64url() == pub_b64

    captured: list[tuple[str, bytes, dict[str, str]]] = []

    def _mock_sender(url: str, *, content: bytes, headers: dict[str, str]) -> int:
        captured.append((url, content, headers))
        return 201

    res = web_push.send_push_to_subscriptions(
        title="Đã xuất video",
        body="Tap 1",
        url="/?tab=tasks",
        tag="task-1",
        sender=_mock_sender,
    )
    assert res == {"sent": 1, "failed": 0, "pruned": 0}
    assert len(captured) == 1

    sent_url, body_bytes, hdrs = captured[0]
    assert sent_url == endpoint
    assert hdrs["Content-Encoding"] == "aes128gcm"
    plain = _decrypt_rfc8291(body_bytes, ua_priv, p256dh, auth).decode("utf-8")
    assert '"title":"Đã xuất video"' in plain
    assert '"url":"/?tab=tasks"' in plain

    # Verify VAPID ES256 JWT signature against exposed public key.
    auth_hdr = hdrs["Authorization"]
    assert auth_hdr.startswith("vapid t=")
    tok = auth_hdr.split("t=", 1)[1].split(",", 1)[0]
    pub_raw = base64.urlsafe_b64decode(pub_b64 + "=" * ((4 - len(pub_b64) % 4) % 4))
    pub_obj = ec.EllipticCurvePublicKey.from_encoded_point(ec.SECP256R1(), pub_raw)
    claims = jwt.decode(tok, pub_obj, algorithms=["ES256"], audience="https://fcm.googleapis.com")
    assert claims["sub"].startswith("mailto:")

    # Dead 410 subscription is automatically pruned.
    prune_res = web_push.send_push_to_subscriptions(
        title="Test",
        body="Gone",
        sender=lambda *_a, **_kw: 410,
    )
    assert prune_res == {"sent": 0, "failed": 0, "pruned": 1}
    assert web_push.count_subscriptions() == 0


def test_notification_preferences_filter_push_dispatch(
    isolated_app: TestClient, monkeypatch: pytest.MonkeyPatch
) -> None:
    client = isolated_app
    monkeypatch.setattr(
        web_push.socket,
        "getaddrinfo",
        lambda host, port, type=0: [(2, 1, 6, "", ("142.250.190.46", port))],
    )
    _, p256dh, auth = _generate_ua_subscription()
    sub_resp = client.post(
        "/api/studio/notifications/subscribe",
        headers=HEADERS,
        json={
            "endpoint": "https://fcm.googleapis.com/fcm/send/pref-test",
            "keys": {"p256dh": p256dh, "auth": auth},
        },
    )
    assert sub_resp.status_code == 200
    assert sub_resp.json()["subscription_count"] == 1

    cfg = client.get("/api/studio/notifications/config", headers=HEADERS).json()
    assert len(cfg["categories"]) == 6
    assert any(cat["id"] == "module_update" for cat in cfg["categories"])
    assert cfg["preferences"]["timeline_render"] is True

    patch = client.patch(
        "/api/studio/notifications/preferences",
        headers=HEADERS,
        json={"preferences": {"timeline_render": False}},
    )
    assert patch.status_code == 200
    assert patch.json()["preferences"]["timeline_render"] is False

    submitted: list[dict[str, Any]] = []
    monkeypatch.setattr(
        web_push._PUSH_EXECUTOR,
        "submit",
        lambda fn, **kw: submitted.append({"fn": fn, **kw}),
    )
    web_push.notify_action_event_async("timeline_render", title="Skip", body="Off")
    assert submitted == []

    web_push.notify_action_event_async("social_publish", title="Send", body="On")
    assert len(submitted) == 1
    assert submitted[0]["title"] == "Send"

    # With 0 browser subscriptions, notify_action_event_async still records Desktop events and delivers when Desktop worker is online.
    web_push.remove_subscription("https://fcm.googleapis.com/fcm/send/pref-test")
    assert web_push.count_subscriptions() == 0
    before_evt = client.get("/api/studio/notifications/events?after_seq=0", headers=HEADERS).json()
    web_push.notify_action_event_async("social_publish", title="Desktop Done", body="Ready")
    after_evt = client.get(
        f"/api/studio/notifications/events?after_seq={before_evt['latest_seq']}",
        headers=HEADERS,
    ).json()
    assert len(after_evt["events"]) == 1
    assert after_evt["events"][0]["title"] == "Desktop Done"

    sent_frames: list[dict[str, Any]] = []
    from studio.backend.modules import muse2api_tunnel

    monkeypatch.setattr(muse2api_tunnel.hub, "is_desktop_worker_connected", lambda: True)

    monkeypatch.setattr(
        muse2api_tunnel.hub,
        "send_desktop_notification",
        lambda payload: sent_frames.append(payload) or 1,
    )
    test_res = client.post(
        "/api/studio/notifications/test",
        headers=HEADERS,
        json={"endpoint": ""},
    )
    assert test_res.status_code == 200
    assert test_res.json()["sent"] == 1
    assert len(sent_frames) == 1
    assert sent_frames[0]["title"] == "MPPMP"

    # Browser-targeted only_endpoint tests must not leak a Desktop toast/event.
    sent_frames.clear()
    before_targeted = client.get("/api/studio/notifications/events?after_seq=0", headers=HEADERS).json()
    targeted_res = client.post(
        "/api/studio/notifications/test",
        headers=HEADERS,
        json={"endpoint": "https://fcm.googleapis.com/fcm/send/pref-test"},
    )
    assert targeted_res.status_code == 200
    assert targeted_res.json()["sent"] == 0
    assert sent_frames == []
    after_targeted = client.get(
        f"/api/studio/notifications/events?after_seq={before_targeted['latest_seq']}",
        headers=HEADERS,
    ).json()
    assert after_targeted["events"] == []

    # Register an Edge Web Push subscription, then verify channel="desktop" skips Web Push completely and can be removed by ID.
    re_sub = client.post(
        "/api/studio/notifications/subscribe",
        headers=HEADERS,
        json={
            "endpoint": "https://fcm.googleapis.com/fcm/send/edge-win",
            "keys": {"p256dh": p256dh, "auth": auth},
            "user_agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Edg/131.0.0.0",
        },
    ).json()
    sub_id = re_sub["subscription"]["id"]
    web_posts: list[str] = []
    monkeypatch.setattr(web_push, "_default_post", lambda url, **_kw: web_posts.append(url) or 201)
    sent_frames.clear()
    desk_only = client.post(
        "/api/studio/notifications/test",
        headers=HEADERS,
        json={"endpoint": "", "channel": "desktop"},
    )
    assert desk_only.status_code == 200
    assert desk_only.json()["sent"] == 1
    assert web_posts == []
    assert len(sent_frames) == 1
    assert sent_frames[0]["body"] == "Thông báo hệ thống Windows đã hoạt động"

    cfg_after = client.get("/api/studio/notifications/config", headers=HEADERS).json()
    assert len(cfg_after["devices"]) == 1
    assert cfg_after["devices"][0]["id"] == sub_id
    assert cfg_after["devices"][0]["label"] == "Windows · Edge"

    del_res = client.delete(f"/api/studio/notifications/subscriptions/{sub_id}", headers=HEADERS)
    assert del_res.status_code == 200
    assert del_res.json()["deleted"] is True
    assert del_res.json()["subscription_count"] == 0


def test_action_jobs_dedup_completion_and_timeline_last_task(
    isolated_app: TestClient, monkeypatch: pytest.MonkeyPatch
) -> None:
    client = isolated_app
    release = False

    def _slow_sync(tid: str, **_kw: Any) -> dict[str, Any]:
        for _ in range(40):
            if release:
                break
            time.sleep(0.02)
        return {"timeline": {"id": tid, "updated_at": 123.0}, "matched_count": 2, "total_slots": 2}

    from studio.backend import flow_bridge

    monkeypatch.setattr(flow_bridge, "sync_flow_inbox", _slow_sync)
    proj = project_store.create_project(name="Jobs Proj", template_id="blank")
    tl = timeline_store.create_timeline({"project_id": proj["id"], "name": "Cut 1"})
    tid = tl["id"]

    timeline_store.set_timeline_last_task(tid, "task-inflight-1")
    assert timeline_store.get_timeline(tid, run_audit=False)["last_task_id"] == "task-inflight-1"

    r1 = client.post(
        "/api/studio/jobs",
        headers=HEADERS,
        json={"action_type": "flow_sync", "scope_type": "timeline", "scope_id": tid},
    )
    r2 = client.post(
        "/api/studio/jobs",
        headers=HEADERS,
        json={"action_type": "flow_sync", "scope_type": "timeline", "scope_id": tid},
    )
    assert r1.status_code == 200 and r2.status_code == 200
    j1 = r1.json()["job"]
    j2 = r2.json()["job"]
    assert j1["job_id"] == j2["job_id"]
    assert j2["deduped"] is True

    active_list = client.get(
        f"/api/studio/jobs?scope_type=timeline&scope_id={tid}&active_only=true",
        headers=HEADERS,
    ).json()["jobs"]
    assert len(active_list) == 1

    release = True
    deadline = time.monotonic() + 3.0
    final_job: dict[str, Any] | None = None
    while time.monotonic() < deadline:
        polled = job_runner.get_job(j1["job_id"])
        if polled and polled["status"] == "completed":
            final_job = polled
            break
        time.sleep(0.03)
    assert final_job is not None
    assert final_job["result"]["matched_count"] == 2


def test_detached_jobs_strict_bijection_with_push_categories(
    isolated_app: TestClient, monkeypatch: pytest.MonkeyPatch
) -> None:
    client = isolated_app
    assert jobs_router.LONG_ACTION_JOB_CATEGORIES
    assert set(jobs_router.LONG_ACTION_JOB_CATEGORIES.values()) <= web_push.VALID_CATEGORY_IDS

    for short_action in (
        "social_analytics_refresh",
        "social_sync_status",
        "flow_swap_take",
        "llm_test",
        "custom_provider_test",
    ):
        resp = client.post(
            "/api/studio/jobs",
            headers=HEADERS,
            json={"action_type": short_action, "scope_type": "global", "scope_id": "x"},
        )
        assert resp.status_code == 400
        assert resp.json()["code"] == "INVALID_ACTION_TYPE"

    with pytest.raises(ValueError, match="valid Web Push category"):
        job_runner.submit_or_attach_job(
            action_type="short_test",
            fn=lambda: {"ok": True},
            notify_category="",
        )

    notifications: list[dict[str, Any]] = []
    monkeypatch.setattr(
        web_push,
        "notify_action_event_async",
        lambda category, **kw: notifications.append({"category": category, **kw}),
    )
    from studio.backend import flow_bridge

    monkeypatch.setattr(
        flow_bridge,
        "sync_flow_inbox",
        lambda tid, **_kw: {"timeline": {"id": tid, "updated_at": 1.0}, "matched_count": 1},
    )
    proj = project_store.create_project(name="Fast Push Proj", template_id="blank")
    tl = timeline_store.create_timeline({"project_id": proj["id"], "name": "Fast Cut"})
    tid = tl["id"]

    start_resp = client.post(
        "/api/studio/jobs",
        headers=HEADERS,
        json={"action_type": "flow_sync", "scope_type": "timeline", "scope_id": tid},
    )
    assert start_resp.status_code == 200
    job_id = start_resp.json()["job"]["job_id"]

    deadline = time.monotonic() + 3.0
    while time.monotonic() < deadline:
        polled = job_runner.get_job(job_id)
        if polled and polled["status"] == "completed":
            break
        time.sleep(0.02)

    deadline_notif = time.monotonic() + 1.0
    while not notifications and time.monotonic() < deadline_notif:
        time.sleep(0.01)

    assert len(notifications) == 1
    assert notifications[0]["category"] == "flow_storyboard_tts"
    assert notifications[0]["title"] == "Đã hoàn tất"
