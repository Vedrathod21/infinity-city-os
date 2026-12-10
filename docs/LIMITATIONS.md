# Known limitations (read before trusting any number)

1. **The AI model is a baseline trained on synthetic images.** Reported accuracy (~97% held-out) measures
   how well it separates *procedurally generated* scenes. Real-world accuracy is unknown and will be lower.
   Next step: fine-tune a detector (e.g. YOLO) on RDD2022 + locally labelled Ahmedabad photos and evaluate on a real held-out set.
2. **Severity is an image-based estimate** (apparent area + contrast). It is not a depth/volume measurement;
   camera distance changes it. Guided framing in the app and a scale reference are needed.
3. **Road network and POIs are illustrative placeholders**, not OpenStreetMap/AMC data.
4. **Priority weights are untuned** design values; calibrate with AMC repair-outcome data.
5. **Before/after scene matching** is a low-resolution correlation: it can fail for large viewpoint changes,
   and returns "inconclusive" when the defect fills most of the frame. Production needs feature matching (homography) and/or a fixed capture guide.
6. **Identity is prototype-grade** (HMAC bearer tokens, dev-token endpoint). Production: OpenID Connect, device attestation, and sybil resistance for citizen voting.
7. **Storage is SQLite + brute-force proximity search.** PostgreSQL/PostGIS schema is provided (docs/schema_postgis.sql) but was NOT executed in the build environment.
8. **Not built/tested here:** Flutter mobile app (a mobile-web reporting page is provided instead), MapLibre tiles, YOLO/PyTorch, offline sync, S3 storage, Docker image, Prometheus/Grafana, real GPS/phone field tests, load tests beyond a single process.
9. Real deployment needs municipal partnership, legal review (privacy law, data retention), and field validation.
