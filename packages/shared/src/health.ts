import { z } from 'zod';

/** Status values shared by every SyncSpace service (aligned with Spring Boot Actuator). */
export const HealthStatus = z.enum(['UP', 'DOWN']);
export type HealthStatus = z.infer<typeof HealthStatus>;

/** Body of `GET /health` on the collab server and `GET /api/v1/health` on the backend. */
export const ServiceHealth = z.object({
  service: z.string(),
  status: HealthStatus,
  time: z.string(),
  checks: z.record(z.string(), HealthStatus).optional(),
});
export type ServiceHealth = z.infer<typeof ServiceHealth>;

/** Overall status is UP only when every dependency check is UP. */
export function aggregateStatus(checks: Record<string, HealthStatus>): HealthStatus {
  return Object.values(checks).every((s) => s === 'UP') ? 'UP' : 'DOWN';
}
