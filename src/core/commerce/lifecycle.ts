export const ORDER_STATUSES = [
  "PLACED",
  "ACCEPTED",
  "PREPARING",
  "OUT_FOR_DELIVERY",
  "DELIVERED",
  "CANCELLED",
] as const;

export type OrderStatus = (typeof ORDER_STATUSES)[number];

export const CANCELLABLE_STATUSES = new Set<OrderStatus>(["PLACED", "ACCEPTED"]);

export const TERMINAL_STATUSES = new Set<OrderStatus>([
  "DELIVERED",
  "CANCELLED",
]);

/**
 * Default lifecycle stage boundaries in seconds (divided by ORDER_SPEED).
 */
export const STAGE_BOUNDARIES_SECONDS = {
  PLACED: 0,
  ACCEPTED: 10,
  PREPARING: 30,
  OUT_FOR_DELIVERY: 90,
  DELIVERED: 180,
} as const;

export function resolveOrderSpeed(override?: number): number {
  if (override !== undefined) {
    return Number.isFinite(override) && override > 0 ? override : 1;
  }
  const raw = process.env.ORDER_SPEED;
  if (!raw) {
    return 1;
  }
  const parsed = Number(raw);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : 1;
}

export interface StageTimestamps {
  placed_at: string;
  accepted_at: string;
  preparing_at: string;
  out_for_delivery_at: string;
  delivered_at: string;
}

export interface OrderLifecycleState {
  status: OrderStatus;
  order_speed: number;
  elapsed_seconds: number;
  remaining_seconds: number;
  remaining_eta_minutes: number;
  stage_timestamps: StageTimestamps;
  next_transition_at: string | null;
}

export function computeOrderLifecycle(input: {
  storedStatus: string;
  placedAt: Date;
  now?: Date;
  orderSpeed?: number;
}): OrderLifecycleState {
  const orderSpeed = resolveOrderSpeed(input.orderSpeed);
  const now = input.now ?? new Date();
  const placedMs = input.placedAt.getTime();
  const elapsedMs = Math.max(0, now.getTime() - placedMs);

  const acceptedMs = (STAGE_BOUNDARIES_SECONDS.ACCEPTED * 1000) / orderSpeed;
  const preparingMs = (STAGE_BOUNDARIES_SECONDS.PREPARING * 1000) / orderSpeed;
  const outForDeliveryMs =
    (STAGE_BOUNDARIES_SECONDS.OUT_FOR_DELIVERY * 1000) / orderSpeed;
  const deliveredMs = (STAGE_BOUNDARIES_SECONDS.DELIVERED * 1000) / orderSpeed;

  const stageTimestamps: StageTimestamps = {
    placed_at: new Date(placedMs).toISOString(),
    accepted_at: new Date(placedMs + acceptedMs).toISOString(),
    preparing_at: new Date(placedMs + preparingMs).toISOString(),
    out_for_delivery_at: new Date(placedMs + outForDeliveryMs).toISOString(),
    delivered_at: new Date(placedMs + deliveredMs).toISOString(),
  };

  if (input.storedStatus.toUpperCase() === "CANCELLED") {
    return {
      status: "CANCELLED",
      order_speed: orderSpeed,
      elapsed_seconds: Math.floor(elapsedMs / 1000),
      remaining_seconds: 0,
      remaining_eta_minutes: 0,
      stage_timestamps: stageTimestamps,
      next_transition_at: null,
    };
  }

  let status: OrderStatus = "PLACED";
  let nextTransitionMs: number | null = placedMs + acceptedMs;

  if (elapsedMs >= deliveredMs) {
    status = "DELIVERED";
    nextTransitionMs = null;
  } else if (elapsedMs >= outForDeliveryMs) {
    status = "OUT_FOR_DELIVERY";
    nextTransitionMs = placedMs + deliveredMs;
  } else if (elapsedMs >= preparingMs) {
    status = "PREPARING";
    nextTransitionMs = placedMs + outForDeliveryMs;
  } else if (elapsedMs >= acceptedMs) {
    status = "ACCEPTED";
    nextTransitionMs = placedMs + preparingMs;
  }

  const remainingMs = Math.max(0, placedMs + deliveredMs - now.getTime());
  const remainingSeconds =
    status === "DELIVERED" ? 0 : Math.ceil(remainingMs / 1000);
  const remainingEtaMinutes =
    status === "DELIVERED" ? 0 : Math.ceil(remainingSeconds / 60);

  return {
    status,
    order_speed: orderSpeed,
    elapsed_seconds: Math.floor(elapsedMs / 1000),
    remaining_seconds: remainingSeconds,
    remaining_eta_minutes: remainingEtaMinutes,
    stage_timestamps: stageTimestamps,
    next_transition_at:
      nextTransitionMs !== null
        ? new Date(nextTransitionMs).toISOString()
        : null,
  };
}

export function isTerminalStatus(status: OrderStatus): boolean {
  return TERMINAL_STATUSES.has(status);
}

export function canCancelInStatus(status: OrderStatus): boolean {
  return CANCELLABLE_STATUSES.has(status);
}
