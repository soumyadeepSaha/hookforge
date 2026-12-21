import client from 'prom-client';

export const registry = new client.Registry();
client.collectDefaultMetrics({ register: registry, prefix: 'hookforge_' });

export const httpRequests = new client.Histogram({
  name: 'hookforge_http_request_duration_seconds',
  help: 'HTTP request latency',
  labelNames: ['method', 'route', 'status'] as const,
  buckets: [0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5],
  registers: [registry],
});

export const eventsIngested = new client.Counter({
  name: 'hookforge_events_ingested_total',
  help: 'Events accepted, by origin (source ingest or API)',
  labelNames: ['origin'] as const,
  registers: [registry],
});

export const ingestRejected = new client.Counter({
  name: 'hookforge_ingest_rejected_total',
  help: 'Inbound webhooks rejected, by reason',
  labelNames: ['reason'] as const,
  registers: [registry],
});

export const deliveryAttempts = new client.Counter({
  name: 'hookforge_delivery_attempts_total',
  help: 'Outbound delivery attempts, by outcome',
  labelNames: ['outcome'] as const,
  registers: [registry],
});

export const deliveryDuration = new client.Histogram({
  name: 'hookforge_delivery_duration_seconds',
  help: 'Outbound delivery HTTP latency',
  buckets: [0.05, 0.1, 0.25, 0.5, 1, 2, 5, 10, 30],
  registers: [registry],
});

export const workerInflight = new client.Gauge({
  name: 'hookforge_worker_inflight',
  help: 'Deliveries currently being attempted by this process',
  registers: [registry],
});

export const queueDepth = new client.Gauge({
  name: 'hookforge_queue_depth',
  help: 'Deliveries by status (sampled from the database)',
  labelNames: ['status'] as const,
  registers: [registry],
});
