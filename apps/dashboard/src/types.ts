/** The parts of the API's responses the dashboard reads. */

export type Role = "owner" | "developer" | "analyst";
export type Mode = "test" | "live";

export type Session = {
  accessToken: string;
  user: { id: string; email: string; name: string };
  merchant: { id: string; name: string };
  role: Role;
};

export type Claim = { user: string; name: string; expires_at: string; mine: boolean };

export type Review = {
  id: string;
  status: "open" | "resolved";
  priority: number;
  payment_intent: string;
  decision: string;
  amount: number;
  currency: string;
  email: string | null;
  flagged_by: string[];
  claim: Claim | null;
  resolution: {
    outcome: "approved" | "rejected";
    note: string | null;
    by: string;
    at: string;
    action: "none" | "canceled" | "refunded" | "failed";
    refund: string | null;
    error: string | null;
  } | null;
  history: { type: string; by: string | null; note: string | null; at: string }[];
  created_at: string;
};

export type Reason = {
  rule: string;
  name: string;
  action: "allow" | "review" | "block";
  source: string;
  values: Record<string, unknown>;
};

export type ModelScore = {
  version: string;
  score: number;
  action: string;
  top: { feature: string; logOdds: number }[];
};

export type ReviewDetail = Review & {
  risk_decision: {
    id: string;
    decision: string;
    reasons: Reason[];
    features: Record<string, number | boolean | string | null>;
    context: { ip: string | null; device_id: string | null; user_agent: string | null } | null;
    degraded: boolean;
    model: ModelScore | null;
    created_at: string;
  } | null;
  payment: {
    id: string;
    status: string;
    amount: number;
    currency: string;
    description: string | null;
    customer: { email: string | null; phone: string | null };
    created_at: string;
  } | null;
  customer: {
    payments: {
      id: string;
      amount: number;
      currency: string;
      status: string;
      risk: string | null;
      created_at: string;
    }[];
    past_reviews: { id: string; outcome: string | null; amount: number; at: string | null }[];
  };
};

export type ReviewList = { open: number; data: Review[] };

export type Analysis = {
  headline: string;
  points: { text: string; facts: string[] }[];
  points_removed: number;
  recommendation: "approve" | "reject" | "unsure";
  confidence: "low" | "medium" | "high";
  facts: { id: string; text: string }[];
  model: string;
  usage: { input_tokens: number; output_tokens: number; cost_usd: number };
  generated_at: string;
};

export type SimilarCase = {
  decision: string;
  payment_intent: string;
  label: "fraud" | "legit";
  label_source: string;
  amount: number;
  engine_decision: string;
  distance: number;
  created_at: string;
};

export type Payment = {
  id: string;
  status: string;
  amount: number;
  currency: string;
  customer: { email: string | null };
  risk: { decision: string } | null;
  created_at: string;
};

export type SearchResult = { filters: Record<string, unknown>; data: Payment[] };
