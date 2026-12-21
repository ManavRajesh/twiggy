export const HIGH_VALUE_CONFIRMATION_THRESHOLD = 2000;

export type ExtraConfirmationReason =
  | "OVER_BUDGET"
  | "OVER_2000"
  | "OVER_REQUEST_CAP";

export interface BudgetEvaluation {
  requires_extra_confirmation: boolean;
  reasons: ExtraConfirmationReason[];
}

export function evaluateOrderBudget(
  total: number,
  defaultBudget: number | null,
  requestMaxTotal?: number | null,
): BudgetEvaluation {
  const reasons: ExtraConfirmationReason[] = [];

  if (defaultBudget !== null && total > defaultBudget) {
    reasons.push("OVER_BUDGET");
  }
  if (total > HIGH_VALUE_CONFIRMATION_THRESHOLD) {
    reasons.push("OVER_2000");
  }
  if (
    requestMaxTotal !== undefined &&
    requestMaxTotal !== null &&
    total > requestMaxTotal
  ) {
    reasons.push("OVER_REQUEST_CAP");
  }

  return {
    requires_extra_confirmation: reasons.length > 0,
    reasons,
  };
}

export function formatExtraConfirmationReasons(
  reasons: ExtraConfirmationReason[],
  context: { total: number; requestMaxTotal?: number | null },
): string {
  return reasons
    .map((reason) => {
      if (
        reason === "OVER_REQUEST_CAP" &&
        context.requestMaxTotal !== undefined &&
        context.requestMaxTotal !== null
      ) {
        return `OVER_REQUEST_CAP: ₹${context.total} > ₹${context.requestMaxTotal}`;
      }
      return reason;
    })
    .join(", ");
}
