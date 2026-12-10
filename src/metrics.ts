export interface RequestMetricSample {
  method: string;
  route: string;
  status: number;
  durationMs: number;
}

export class MetricsRegistry {
  private readonly startedAtMs = Date.now();
  private readonly httpRequestsTotal = new Map<string, number>();
  private readonly latencyBucketsMs = [10, 50, 150, 500, 1500];
  private latencyCounts = new Array<number>(6).fill(0);
  private latencySumMs = 0;
  private latencyTotalCount = 0;

  recordHttp(sample: RequestMetricSample): void {
    const normRoute = sample.route.replace(/\/P-\d+/g, "/:pid").replace(/\/R-\d+/g, "/:rid");
    const key = `${sample.method}|${normRoute}|${sample.status}`;
    this.httpRequestsTotal.set(key, (this.httpRequestsTotal.get(key) ?? 0) + 1);

    this.latencyTotalCount += 1;
    this.latencySumMs += sample.durationMs;
    let placed = false;
    for (let i = 0; i < this.latencyBucketsMs.length; i++) {
      if (sample.durationMs <= this.latencyBucketsMs[i]) {
        this.latencyCounts[i] += 1;
        placed = true;
      }
    }
    if (!placed) {
      this.latencyCounts[this.latencyBucketsMs.length] += 1;
    } else {
      this.latencyCounts[this.latencyBucketsMs.length] += 1;
    }
  }

  renderPrometheus(nodeStats: {
    problems_total: number;
    problems_by_status: Record<string, number>;
    reports_by_decision: Record<string, number>;
    audit: { ok: boolean; length: number };
    avg_fix_hours?: number;
  }): string {
    const lines: string[] = [
      "# HELP icos_uptime_seconds Process uptime in seconds",
      "# TYPE icos_uptime_seconds gauge",
      `icos_uptime_seconds ${Math.round((Date.now() - this.startedAtMs) / 1000)}`,
      "# HELP icos_problems_total Total civic defect problems tracked by status",
      "# TYPE icos_problems_total gauge",
    ];

    for (const [status, count] of Object.entries(nodeStats.problems_by_status)) {
      lines.push(`icos_problems_total{status="${status}"} ${count}`);
    }

    lines.push("# HELP icos_reports_total Reports processed by triage decision");
    lines.push("# TYPE icos_reports_total counter");
    for (const [dec, count] of Object.entries(nodeStats.reports_by_decision)) {
      lines.push(`icos_reports_total{decision="${dec}"} ${count}`);
    }

    lines.push("# HELP icos_audit_chain_intact 1 if SHA-256 hash chain passes full verification");
    lines.push("# TYPE icos_audit_chain_intact gauge");
    lines.push(`icos_audit_chain_intact ${nodeStats.audit.ok ? 1 : 0}`);
    lines.push("# HELP icos_audit_events_total Length of SHA-256 audit ledger");
    lines.push("# TYPE icos_audit_events_total counter");
    lines.push(`icos_audit_events_total ${nodeStats.audit.length}`);

    lines.push("# HELP icos_http_requests_total HTTP requests handled by route and status");
    lines.push("# TYPE icos_http_requests_total counter");
    for (const [key, count] of this.httpRequestsTotal.entries()) {
      const [method, route, status] = key.split("|");
      lines.push(
        `icos_http_requests_total{method="${method}",route="${route}",status="${status}"} ${count}`,
      );
    }

    lines.push("# HELP icos_http_request_duration_ms HTTP request duration histogram in ms");
    lines.push("# TYPE icos_http_request_duration_ms histogram");
    for (let i = 0; i < this.latencyBucketsMs.length; i++) {
      lines.push(
        `icos_http_request_duration_ms_bucket{le="${this.latencyBucketsMs[i]}"} ${this.latencyCounts[i]}`,
      );
    }
    lines.push(`icos_http_request_duration_ms_bucket{le="+Inf"} ${this.latencyTotalCount}`);
    lines.push(`icos_http_request_duration_ms_sum ${Math.round(this.latencySumMs * 100) / 100}`);
    lines.push(`icos_http_request_duration_ms_count ${this.latencyTotalCount}`);
    return lines.join("\n") + "\n";
  }
}

export function structuredLog(
  level: "info" | "warn" | "error",
  event: string,
  fields: Record<string, unknown>,
): void {
  if (process.env.VITEST) return;
  const line = JSON.stringify({
    ts: new Date().toISOString(),
    level,
    event,
    ...fields,
  });
  if (level === "error") console.error(line);
  else console.log(line);
}
