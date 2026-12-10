import io
import json

import pytest

from icos import federation
from icos.api import create_app
from icos.errors import AuthError, Conflict, ValidationError
from icos.security import make_token
from icos.service import CityNode

from .conftest import LAT, LON, T0, Clock, photo

SECRET = b"api-test-secret"


@pytest.fixture
def client(node):
    app = create_app(node, secret=SECRET, dev=True)
    return app.test_client()


def tok(user, role, clock=T0):
    return {"Authorization": "Bearer " + make_token(SECRET, user, role, now=clock)}


def post_report(client, user="u1", img=None, lat=LAT, lon=LON, role="citizen"):
    return client.post("/api/v1/reports", headers=tok(user, role),
                       data={"image": (io.BytesIO(img or photo("pothole", 1, severity=0.8)), "p.jpg"),
                             "lat": str(lat), "lon": str(lon), "accuracy_m": "8", "device_id": "t"},
                       content_type="multipart/form-data")


def test_health_and_static_pages(client):
    assert client.get("/api/v1/health").get_json()["status"] == "ok"
    for url in ("/", "/report", "/static/tokens.css"):
        assert client.get(url).status_code == 200
    r = client.get("/api/v1/health")
    assert r.headers["X-Content-Type-Options"] == "nosniff" and r.headers["Cache-Control"] == "no-store"


def test_auth_required_and_role_enforced(client):
    assert client.post("/api/v1/reports").status_code == 401
    assert client.post("/api/v1/reports", headers={"Authorization": "Bearer junk"}).status_code == 401
    assert client.post("/api/v1/problems/P-000001/assign", headers=tok("c", "citizen"), json={"crew": "x"}).status_code == 403
    expired = {"Authorization": "Bearer " + make_token(SECRET, "u", "citizen", ttl_s=1, now=T0 - 100)}
    assert client.post("/api/v1/reports", headers=expired).status_code == 401


def test_report_roundtrip_and_open_data(client):
    r = post_report(client)
    j = r.get_json()
    assert r.status_code == 201 and j["decision"] == "accepted" and j["problem_id"] == "P-000001"
    geo = client.get("/api/v1/open-data/problems.geojson")
    assert geo.mimetype == "application/geo+json" and len(geo.get_json()["features"]) == 1
    lst = client.get("/api/v1/problems").get_json()
    assert lst[0]["id"] == "P-000001" and '"reporter"' not in json.dumps(lst) and '"assigned_to"' not in json.dumps(lst)
    assert client.get("/api/v1/problems?min_priority=99").get_json() == []
    assert client.get("/api/v1/problems?bbox=1,2,3").status_code == 422
    assert client.get("/api/v1/stats").get_json()["problems_total"] == 1
    assert client.get("/api/v1/audit/verify").get_json()["ok"] is True


def test_api_errors_are_json(client):
    assert client.post("/api/v1/reports", headers=tok("u", "citizen"), data={"lat": "1"}).get_json()["error"] == "image_required"
    r = client.post("/api/v1/reports", headers=tok("u", "citizen"), content_type="multipart/form-data",
                    data={"image": (io.BytesIO(b"x"), "a.jpg"), "lat": "999", "lon": "1"})
    assert r.status_code == 422 and r.get_json()["error"] == "coordinates_invalid"
    assert client.get("/api/v1/problems/NOPE").status_code == 404


def test_problem_detail_visibility_by_role(client):
    post_report(client)
    anon = client.get("/api/v1/problems/P-000001").get_json()
    assert set(anon) == {"public", "priority"}
    staff = client.get("/api/v1/problems/P-000001", headers=tok("a", "admin")).get_json()
    assert "reports" in staff and "timeline" in staff
    assert client.get("/api/v1/problems/P-000001/image/before").status_code == 401
    img = client.get("/api/v1/problems/P-000001/image/before", headers=tok("a", "admin"))
    assert img.status_code == 200 and img.mimetype == "image/jpeg"


def test_full_http_lifecycle(client):
    post_report(client, "u1")
    post_report(client, "u2", lat=LAT + 0.00002)
    a = client.post("/api/v1/problems/P-000001/assign", headers=tok("adm", "admin"), json={"crew": "crew1"})
    assert a.status_code == 200 and a.get_json()["status"] == "ASSIGNED"
    p = client.get("/api/v1/problems/P-000001", headers=tok("adm", "admin")).get_json()
    rp = client.post("/api/v1/problems/P-000001/repair", headers=tok("crew1", "crew"), content_type="multipart/form-data",
                     data={"image": (io.BytesIO(photo("patch", 1)), "after.jpg"), "lat": str(p["lat"]), "lon": str(p["lon"])})
    assert rp.status_code == 201 and rp.get_json()["system_check_pass"] is True
    assert client.post("/api/v1/problems/P-000001/verify", headers=tok("crew1", "crew"), json={"outcome": "fixed"}).status_code == 403
    assert client.post("/api/v1/problems/P-000001/verify", headers=tok("v1", "verifier"), json={"outcome": "bogus"}).status_code == 422
    done = client.post("/api/v1/problems/P-000001/verify", headers=tok("v1", "verifier"), json={"outcome": "fixed"})
    assert done.get_json()["status"] == "VERIFIED_COMPLETE"
    o311 = client.get("/api/v1/open311/requests").get_json()
    assert o311[0]["status"] == "closed" and o311[0]["service_code"] == "road_pothole"
    assert client.get("/api/v1/audit/verify").get_json()["ok"]


def test_dev_token_disabled_in_production_mode(node):
    c = create_app(node, secret=SECRET, dev=False).test_client()
    assert c.post("/api/v1/auth/dev-token", json={"user": "x", "role": "admin"}).status_code in (404, 405)


def test_dev_token_issue(client):
    t = client.post("/api/v1/auth/dev-token", json={"user": "x", "role": "citizen"}).get_json()["token"]
    assert client.post("/api/v1/reports", headers={"Authorization": "Bearer " + t}).get_json()["error"] == "image_required"
    assert client.post("/api/v1/auth/dev-token", json={"user": "x", "role": "root"}).status_code == 422


# ---------------- federation ----------------
@pytest.fixture
def two_nodes(tmp_path):
    ca, cb = Clock(T0), Clock(T0 + 5)
    a = CityNode(tmp_path / "a", node_id="ICOS-AMD-PILOT", clock=ca)
    b = CityNode(tmp_path / "b", node_id="ICOS-OTHER-CITY", clock=cb)
    return a, b, federation.NodeIdentity.generate(), federation.NodeIdentity.generate()


def seed(node):
    node.submit_report(user="u1", device="d", image_bytes=photo("pothole", 1), lat=LAT, lon=LON, accuracy_m=8)


def test_signed_bundle_verified_and_imported(two_nodes):
    a, b, ida, idb = two_nodes
    seed(a)
    bundle = federation.export_bundle(a, ida)
    trusted = {a.node_id: ida.public_hex()}
    res = federation.import_bundle(b, bundle, trusted)
    assert res == {"node_id": a.node_id, "imported": 1}
    peers = federation.peer_problems(b)
    assert peers[0]["global_id"] == "ICOS-AMD-PILOT:P-000001"
    assert b.store.verify_chain()["ok"]


def test_bundle_tamper_wrong_key_and_malformed_rejected(two_nodes):
    a, b, ida, idb = two_nodes
    seed(a)
    bundle = federation.export_bundle(a, ida)
    trusted = {a.node_id: ida.public_hex()}
    forged = json.loads(json.dumps(bundle))
    forged["body"]["problems"][0]["priority"] = 99.9
    with pytest.raises(AuthError):
        federation.verify_bundle(forged, trusted)
    with pytest.raises(AuthError):                                 # attacker signs with own key, claims our node id
        federation.verify_bundle(federation.export_bundle(a, idb), trusted)
    with pytest.raises(AuthError):                                 # unknown node
        federation.verify_bundle(bundle, {})
    with pytest.raises(ValidationError):
        federation.verify_bundle({"nope": 1}, trusted)
    bad_schema = json.loads(json.dumps(bundle))
    bad_schema["body"]["schema"] = "other/9"
    with pytest.raises(ValidationError):
        federation.verify_bundle(bad_schema, trusted)


def test_replay_and_self_import_refused(two_nodes):
    a, b, ida, _ = two_nodes
    seed(a)
    bundle = federation.export_bundle(a, ida)
    trusted = {a.node_id: ida.public_hex()}
    federation.import_bundle(b, bundle, trusted)
    with pytest.raises(Conflict):
        federation.import_bundle(b, bundle, trusted)               # replay of same / older bundle
    with pytest.raises(Conflict):
        federation.import_bundle(a, bundle, trusted)               # own bundle


def test_identity_seed_roundtrip():
    i = federation.NodeIdentity.generate()
    j = federation.NodeIdentity.from_seed_hex(i.seed_hex())
    assert i.public_hex() == j.public_hex()
