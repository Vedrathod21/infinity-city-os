import fs from "node:fs";
import path from "node:path";
import {
  Document,
  HeadingLevel,
  Packer,
  Paragraph,
  Table,
  TableCell,
  TableRow,
  TextRun,
  WidthType,
} from "docx";

function heading(text: string, level: (typeof HeadingLevel)[keyof typeof HeadingLevel]) {
  return new Paragraph({ text, heading: level, spacing: { before: 260, after: 120 } });
}

function para(text: string, boldPrefix?: string) {
  const children: TextRun[] = [];
  if (boldPrefix) {
    children.push(new TextRun({ text: boldPrefix, bold: true }));
  }
  children.push(new TextRun({ text }));
  return new Paragraph({ children, spacing: { after: 110 } });
}

function makeTable(headers: string[], rows: string[][]) {
  return new Table({
    width: { size: 100, type: WidthType.PERCENTAGE },
    rows: [
      new TableRow({
        children: headers.map(
          (h) =>
            new TableCell({
              children: [new Paragraph({ children: [new TextRun({ text: h, bold: true })] })],
            }),
        ),
      }),
      ...rows.map(
        (r) =>
          new TableRow({
            children: r.map(
              (cell) =>
                new TableCell({
                  children: [new Paragraph({ text: cell })],
                }),
            ),
          }),
      ),
    ],
  });
}

async function main() {
  const doc = new Document({
    sections: [
      {
        children: [
          new Paragraph({
            children: [new TextRun({ text: "CLOUD DYNASTY — INFINITY CITY OS", bold: true, size: 36 })],
            spacing: { after: 120 },
          }),
          new Paragraph({
            children: [
              new TextRun({
                text: "Free-Tier Multi-Model & Open-Data Civic Architecture Report (v0.2.0)",
                italics: true,
                size: 26,
              }),
            ],
            spacing: { after: 200 },
          }),
          para(
            "Node: ahmedabad-pilot-01 · Runtime: Node.js 22 + Express + TypeScript · Status: Verified Build",
          ),

          heading("1. Executive Summary & Task Understanding", HeadingLevel.HEADING_1),
          para(
            "Infinity City OS transforms citizen road-defect observations into verified, prioritized, and cryptographically auditable municipal repairs while preserving city-level sovereignty. Following the Cloud Dynasty / Infinity Dynasty engineering mandate, this upgrade introduces zero-cost free-tier external civic data integrations, a fast-first multi-model ensemble triage cascade, and full Ed25519 federated open-data bundle signing.",
          ),

          heading("2. Activated & Discovered Professional Teams", HeadingLevel.HEADING_1),
          makeTable(
            ["Department", "Activated Roles", "Discovered Missing Expertise"],
            [
              [
                "Civic Intelligence",
                "GIS Engineer, CV Engineer, Priority Systems Designer",
                "Monsoon Hydrology & Weather Risk Analyst (for Open-Meteo precipitation coupling)",
              ],
              [
                "Platform & APIs",
                "Backend Architect, Open-Data Engineer",
                "Rate-Limit & Cache Reliability Engineer (for 1 req/s OSM Nominatim compliance)",
              ],
              [
                "AI & Multi-Modeling",
                "Applied ML Engineer, Inference Router Architect",
                "Calibrated Cascade Auditor (prevents fabricated fallbacks when API keys are absent)",
              ],
              [
                "Security & Federation",
                "Cryptography & RBAC Engineer, Civic Privacy Officer",
                "Canonical JSON Ed25519 Signature Auditor",
              ],
            ],
          ),

          heading("3. Four-Layer System Architecture & Live Integrations", HeadingLevel.HEADING_1),
          makeTable(
            ["Layer", "Implemented Modules", "Verified Capability"],
            [
              [
                "1. Observation",
                "server.ts, public/report.html, src/imaging.ts",
                "EXIF-stripping JPEG normalization, blur/brightness gate, browser geolocation + OSM street resolution",
              ],
              [
                "2. City Intelligence",
                "src/classifier.ts, src/multiModel.ts, src/civicContext.ts, src/duplicates.ts",
                "Stage-1 local CV baseline (0ms external cost), optional Stage-2 vision escalation, dHash + spatial deduplication, Open-Meteo weather",
              ],
              [
                "3. Decision",
                "src/priority.ts, src/cityData.ts",
                "Explainable 0-100 6-factor priority score coupled with live monsoon road-moisture advisory",
              ],
              [
                "4. Action & Accountability",
                "src/service.ts, src/federation.ts, src/security.ts",
                "5-state workflow, SHA-256 hash-chained audit log, Open311 v2, GeoJSON, Ed25519 bundle sign & verify",
              ],
            ],
          ),

          heading("4. Free-Tier Multi-Model & API Selection Matrix", HeadingLevel.HEADING_1),
          makeTable(
            ["Capability", "Selected Free-Tier Provider", "Auth / Rate Limit", "Fallback Policy"],
            [
              [
                "Weather & Rain Risk",
                "Open-Meteo Forecast",
                "None (free tier, 10k/day)",
                "15-min TTL cache; marks unavailable explicitly if offline",
              ],
              [
                "Street Reverse Geocode",
                "OpenStreetMap Nominatim",
                "None (1 req/s + User-Agent)",
                "1.1s serialized queue + grid cache -> local pilot road graph",
              ],
              [
                "Stage-1 Vision Gate",
                "In-process Sharp + Logistic Regression",
                "Local CPU ($0, offline)",
                "Fast-exits >= 0.85 confidence without external calls",
              ],
              [
                "Stage-2 Uncertain Escalation",
                "gemini-4-hydrogen / HF Inference",
                "Optional server env key only",
                "Preserves Stage-1 needs_review honestly if unconfigured",
              ],
            ],
          ),

          heading("5. Audit Findings & Remaining Real-World Limitations", HeadingLevel.HEADING_1),
          para(
            "1. Synthetic CV Baseline: Stage-1 weights remain trained on procedurally generated scenes; real-world Ahmedabad street imagery is required for production calibration.",
            "Limitation 1 — ",
          ),
          para(
            "2. In-Memory Node State: Current Node.js deployment uses seeded in-memory storage (16 pilot items); production requires PostgreSQL/PostGIS (docs/schema_postgis.sql).",
            "Limitation 2 — ",
          ),
          para(
            "3. Stage-2 Provider Keys: External Stage-2 escalation activates only when server-side GEMINI_API_KEY or HF_API_TOKEN is supplied; no keys are stored in client bundles.",
            "Limitation 3 — ",
          ),
          para(
            "4. Output Formats: This DOCX deliverable was generated directly in /docs/; LibreOffice/Pandoc PDF conversion is unavailable in the runtime container.",
            "Limitation 4 — ",
          ),
        ],
      },
    ],
  });

  const outPath = path.join(process.cwd(), "docs", "Infinity_City_OS_FreeTier_Architecture_Report.docx");
  const buf = await Packer.toBuffer(doc);
  fs.writeFileSync(outPath, buf);
  const stat = fs.statSync(outPath);
  console.log(`Generated ${outPath} (${stat.size} bytes)`);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
