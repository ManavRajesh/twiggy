import { GuardrailError } from "../guardrails/errors";
import {
  classifyAffirmative,
  isExtraConfirmationQuestion,
} from "./affirmative";

export interface ConversationGateState {
  pendingConfirmationId: string | null;
  pendingRequiresExtra: boolean;
  pendingExtraPrompted: boolean;
  pendingSetAt: Date | null;
}

export interface OrderGateContext {
  conversation: ConversationGateState;
  currentUserMessage: string;
  currentTurnStartedAt: Date;
  requestedConfirmationId: string;
  requestedAcknowledgeExtra: boolean;
  previewedInThisTurn: boolean;
  previousAssistantMessage: string | null;
}

const CART_MUTATING_TOOLS = new Set([
  "add_to_cart",
  "update_cart_item",
  "clear_cart",
]);

export function isCartMutatingTool(toolName: string): boolean {
  return CART_MUTATING_TOOLS.has(toolName);
}

export function assertOrderGateAllowed(ctx: OrderGateContext): void {
  const { conversation } = ctx;

  // (a) Pending confirmation must exist and match exactly.
  if (!conversation.pendingConfirmationId) {
    throw new GuardrailError(
      409,
      "GATE_CONFIRMATION_REQUIRED",
      "No pending order confirmation exists. Call preview_order, show the summary to the user, and wait for their explicit confirmation in the next turn.",
      { rule: "NO_PENDING_CONFIRMATION" },
    );
  }
  if (ctx.requestedConfirmationId !== conversation.pendingConfirmationId) {
    throw new GuardrailError(
      409,
      "GATE_CONFIRMATION_REQUIRED",
      "The provided confirmation_id does not match the conversation's pending confirmation.",
      {
        rule: "CONFIRMATION_ID_MISMATCH",
        expected_confirmation_present: true,
      },
    );
  }

  // (b) Preview must have happened in an EARLIER assistant turn than this user message.
  if (ctx.previewedInThisTurn) {
    throw new GuardrailError(
      409,
      "GATE_CONFIRMATION_REQUIRED",
      "Cannot call preview_order and place_order in the same turn. Show the preview and wait for the user's reply.",
      { rule: "SAME_TURN_PREVIEW_AND_PLACE" },
    );
  }
  if (
    !conversation.pendingSetAt ||
    conversation.pendingSetAt.getTime() >= ctx.currentTurnStartedAt.getTime()
  ) {
    throw new GuardrailError(
      409,
      "GATE_CONFIRMATION_REQUIRED",
      "Pending confirmation was not created in an earlier turn. Ask the user to confirm first.",
      { rule: "PREVIEW_NOT_PRIOR_TURN" },
    );
  }

  // (c) Current user message must be an explicit affirmative.
  const affirmative = classifyAffirmative(ctx.currentUserMessage);
  if (!affirmative.isAffirmative) {
    throw new GuardrailError(
      409,
      "GATE_CONFIRMATION_REQUIRED",
      `User message is not an explicit affirmative confirmation (${affirmative.reason ?? "not confirmed"}). Ask the user to confirm clearly before placing the order.`,
      { rule: "NOT_AFFIRMATIVE", reason: affirmative.reason },
    );
  }

  // (d) Extra confirmation requires prior assistant extra-confirmation question + fresh affirmative + acknowledge_extra=true.
  if (conversation.pendingRequiresExtra) {
    const priorAskedExtra =
      conversation.pendingExtraPrompted &&
      ctx.previousAssistantMessage !== null &&
      isExtraConfirmationQuestion(ctx.previousAssistantMessage);

    if (!priorAskedExtra) {
      throw new GuardrailError(
        409,
        "GATE_CONFIRMATION_REQUIRED",
        "This order requires extra confirmation (over budget or over ₹2,000). State the total and reason(s), ask the user to confirm again, and wait for their fresh affirmative reply.",
        { rule: "EXTRA_QUESTION_NOT_YET_ASKED" },
      );
    }
    if (!ctx.requestedAcknowledgeExtra) {
      throw new GuardrailError(
        409,
        "GATE_CONFIRMATION_REQUIRED",
        "Set acknowledge_extra=true only after the user gave a fresh affirmative to the extra-confirmation question.",
        { rule: "ACKNOWLEDGE_EXTRA_MISSING" },
      );
    }
  }
}
