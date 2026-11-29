import { ApiError } from "../errors.js";
import type { PaymentIntent } from "../payments/models.js";
import { assessPayment, type RiskContext, type RiskDeps } from "./engine.js";

const OPEN_FOR_PAYMENT = new Set(["requires_payment", "failed"]);

/**
 * Runs the risk engine on a payment attempt, once per attempt: opening the checkout again
 * (a page refresh) doesn't count twice. An attempt is assessed again only after a block,
 * so a blocked customer retrying keeps counting against their IP.
 *
 * A block answers 402 with no reasons: telling a fraudster which rule caught them helps
 * them. The merchant sees the reasons in the dashboard.
 */
export async function assessAttempt(
  deps: RiskDeps,
  intent: PaymentIntent,
  context: RiskContext,
): Promise<PaymentIntent> {
  const decided = intent.risk?.decision;
  if (
    !OPEN_FOR_PAYMENT.has(intent.status) ||
    intent.gateway?.orderId ||
    (decided && decided !== "block")
  ) {
    return intent;
  }
  const assessment = await assessPayment(deps, intent, context);
  if (assessment.decision === "block") {
    throw new ApiError(
      402,
      "payment_blocked",
      "This payment can't be completed. If you think this is a mistake, contact the merchant.",
    );
  }
  return {
    ...intent,
    risk: {
      decision: assessment.decision,
      decisionId: assessment.decisionId,
      assessedAt: new Date(),
    },
  };
}
