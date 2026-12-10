"""HTTP API (Flask). FastAPI is the long-term target named in the charter; Flask
was used here because it was available offline in the build environment. The
service layer is framework-independent so the swap is mechanical."""
from __future__ import annotations

import os
from pathlib import Path

from flask import Flask, Response, jsonify, request, send_from_directory

from . import city_data, federation
from .errors import AuthError, ICOSError, NotFound, ValidationError
from .security import make_token, require_role, verify_token
from .service import CityNode

WEB = Path(__file__).with_name("web")


def create_app(node: CityNode, secret: bytes | None = None, dev: bool | None = None) -> Flask:
    app = Flask(__name__, static_folder=None)
    app.config["MAX_CONTENT_LENGTH"] = 14 * 1024 * 1024
    secret = secret or os.environ.get("ICOS_SECRET", "").encode() or os.urandom(32)
    dev = bool(os.environ.get("ICOS_DEV")) if dev is None else dev
    app.config["ICOS_SECRET"] = secret

    def identity():
        h = request.headers.get("Authorization", "")
        if not h.startswith("Bearer "):
            raise AuthError("missing_bearer_token")
        return verify_token(secret, h[7:], now=node.clock())

    def need(*roles):
        ident = identity()
        require_role(ident, *roles)
        return ident

    @app.errorhandler(ICOSError)
    def _err(e):
        return jsonify({"error": e.code, "message": e.message}), e.status

    @app.errorhandler(413)
    def _too_big(_):
        return jsonify({"error": "payload_too_large"}), 413

    @app.after_request
    def _headers(r):
        r.headers["X-Content-Type-Options"] = "nosniff"
        r.headers["Referrer-Policy"] = "no-referrer"
        r.headers["Cache-Control"] = "no-store"
        return r

    # ---- web ----------------------------------------------------------
    @app.get("/")
    def home():
        return send_from_directory(WEB, "dashboard.html")

    @app.get("/report")
    def report_page():
        return send_from_directory(WEB, "report.html")

    @app.get("/static/<path:name>")
    def static_files(name):
        return send_from_directory(WEB, name)

    # ---- auth (dev only) ----------------------------------------------
    if dev:
        @app.post("/api/v1/auth/dev-token")
        def dev_token():
            d = request.get_json(force=True, silent=True) or {}
            try:
                return jsonify({"token": make_token(secret, str(d.get("user", "")) or "anon",
                                                     d.get("role", "citizen"), now=node.clock())})
            except ValueError:
                raise ValidationError("role_invalid", "role_invalid")

    # ---- public / open data -------------------------------------------
    @app.get("/api/v1/health")
    def health():
        return jsonify({"status": "ok", "node": node.node_id, "model": node.clf.model_version})

    @app.get("/api/v1/city/layers")
    def layers():
        return jsonify(city_data.layers())

    @app.get("/api/v1/stats")
    def stats():
        return jsonify(node.stats())

    @app.get("/api/v1/open-data/problems.geojson")
    def open_geojson():
        return Response(__import__("json").dumps(node.geojson(request.args.get("status"))),
                        mimetype="application/geo+json")

    @app.get("/api/v1/open311/requests")
    def open311():
        return jsonify([federation.to_open311(node, node.public_view(p)) for p in node.list_problems()])

    @app.get("/api/v1/audit/verify")
    def audit():
        return jsonify(node.store.verify_chain())

    # ---- problems -----------------------------------------------------
    @app.get("/api/v1/problems")
    def problems():
        bbox = request.args.get("bbox")
        bb = [float(x) for x in bbox.split(",")] if bbox else None
        if bb and len(bb) != 4:
            raise ValidationError("bbox_invalid", "bbox_invalid")
        rows = node.list_problems(request.args.get("status"), bb, request.args.get("min_priority", type=float))
        return jsonify([node.public_view(p) for p in rows])

    @app.get("/api/v1/problems/<pid>")
    def problem(pid):
        d = node.problem_detail(pid)
        ident = None
        try:
            ident = identity()
        except AuthError:
            pass
        if not ident or ident["role"] not in ("admin", "crew", "verifier"):
            return jsonify({"public": node.public_view(d), "priority": d["priority_detail"]})
        return jsonify(d)

    @app.get("/api/v1/problems/<pid>/image/<which>")
    def problem_image(pid, which):
        need("admin", "crew", "verifier")
        if which == "before":
            r = node.store.one("SELECT image_path FROM reports WHERE problem_id=? AND image_path IS NOT NULL "
                               "ORDER BY ai_conf DESC LIMIT 1", (pid,))
        else:
            r = node.store.one("SELECT image_path FROM repairs WHERE problem_id=? ORDER BY created_at DESC LIMIT 1", (pid,))
        if not r:
            raise NotFound("image not found")
        return Response(node.store.load_image_bytes(r["image_path"]), mimetype="image/jpeg")

    # ---- reporting ----------------------------------------------------
    def _img():
        f = request.files.get("image")
        if not f:
            raise ValidationError("image_required", "image_required")
        return f.read()

    @app.post("/api/v1/reports")
    def submit():
        ident = need("citizen", "crew", "verifier", "admin")
        form = request.form
        res = node.submit_report(
            user=ident["user"], device=form.get("device_id", ""), image_bytes=_img(),
            lat=form.get("lat"), lon=form.get("lon"), accuracy_m=form.get("accuracy_m", 10.0),
            captured_at=form.get("captured_at") or None, category=form.get("category", "pothole"))
        return jsonify(res), 201

    @app.post("/api/v1/reports/<rid>/review")
    def review(rid):
        ident = need("admin")
        d = request.get_json(force=True, silent=True) or {}
        return jsonify(node.review_report(rid, ident["user"], bool(d.get("approve"))))

    # ---- workflow -----------------------------------------------------
    @app.post("/api/v1/problems/<pid>/assign")
    def assign(pid):
        ident = need("admin")
        d = request.get_json(force=True, silent=True) or {}
        if not d.get("crew"):
            raise ValidationError("crew_required", "crew_required")
        return jsonify(node.public_view(node.assign(pid, ident["user"], d["crew"])))

    @app.post("/api/v1/problems/<pid>/repair")
    def repair(pid):
        ident = need("crew")
        f = request.form
        return jsonify(node.claim_repair(pid, ident["user"], _img(), f.get("lat"), f.get("lon"),
                                         f.get("accuracy_m", 10.0), f.get("notes", ""))), 201

    @app.post("/api/v1/problems/<pid>/field-confirm")
    def field_confirm(pid):
        ident = need("verifier", "admin")
        return jsonify(node.public_view(node.field_confirm(pid, ident["user"])))

    @app.post("/api/v1/problems/<pid>/verify")
    def verify(pid):
        ident = need("verifier")
        d = request.get_json(force=True, silent=True) or {}
        return jsonify(node.public_view(node.verify(pid, ident["user"], d.get("outcome"))))

    @app.post("/api/v1/problems/<pid>/feedback")
    def feedback(pid):
        ident = need("citizen")
        d = request.get_json(force=True, silent=True) or {}
        return jsonify(node.public_view(node.feedback(pid, ident["user"], d.get("kind"))))

    return app
