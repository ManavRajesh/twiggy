import { AppError } from "../domain/errors";

export type GuardrailErrorCode =
  | "DIET_CONFLICT"
  | "ALLERGEN_CONFLICT"
  | "EXTRA_CONFIRMATION_REQUIRED"
  | "CONFIRMATION_NOT_FOUND"
  | "CONFIRMATION_EXPIRED"
  | "CONFIRMATION_USED"
  | "CONFIRMATION_FORBIDDEN"
  | "CART_CHANGED"
  | "CART_EMPTY"
  | "CART_RESTAURANT_MISMATCH"
  | "RESTAURANT_CLOSED"
  | "GATE_CONFIRMATION_REQUIRED";

export interface GuardrailErrorPayload {
  code: GuardrailErrorCode;
  message: string;
  details?: Record<string, unknown>;
}

export class GuardrailError extends AppError {
  declare readonly code: GuardrailErrorCode;
  declare readonly details?: Record<string, unknown>;

  constructor(
    status: number,
    code: GuardrailErrorCode,
    message: string,
    details?: Record<string, unknown>,
  ) {
    super(status, code, message, details);
    this.name = "GuardrailError";
  }

  toJSON(): GuardrailErrorPayload {
    return {
      code: this.code,
      message: this.message,
      ...(this.details !== undefined ? { details: this.details } : {}),
    };
  }
}

export function isGuardrailError(error: unknown): error is GuardrailError {
  return error instanceof GuardrailError;
}
