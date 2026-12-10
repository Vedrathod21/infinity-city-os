import type { PublicProblemView } from "./service.ts";

export function toOpen311(nodeId: string, pub: PublicProblemView) {
  const iso = (t: number) => new Date(t * 1000).toISOString();
  return {
    service_request_id: `${nodeId}:${pub.id}`,
    status: pub.status === "VERIFIED_COMPLETE" ? "closed" : "open",
    service_code: "road_pothole",
    service_name: "Pothole",
    description: `Pothole (${pub.severity} severity, priority ${pub.priority}) - trust: ${pub.trust}`,
    lat: pub.lat,
    long: pub.lon,
    requested_datetime: iso(pub.first_seen),
    updated_datetime: iso(pub.last_seen),
    agency_responsible: null,
  };
}
