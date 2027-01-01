export type CustomerState = 'paying' | 'ending' | 'past_due' | 'trial' | 'agreement' | 'free' | 'suspended';
export type Customer = {
  id: string; name: string; slug: string; plan: string; state: CustomerState; endsAt: string | null; autoRenews: boolean;
  timesPaid: number; totalPaidKobo: number; lastPaidAt: string | null; owner: { name: string; email: string } | null; lastScanAt: string | null; createdAt: string;
};
export type AdminOverview = {
  customers: number;
  byPlan: Record<string, number>;
  byState: Record<CustomerState, number>;
  monthlyKobo: number;
  signups: { now: number; before: number };
  received: { totalKobo: number; vatKobo: number; payments: number; beforeKobo: number };
  failedPayments: number;
  weeks: { week: string; n: number }[];
  attention: Customer[];
};
export type StaffAction = { id: number; by: string; action: string; orgId: string | null; orgName: string | null; reason: string | null; meta: Record<string, unknown> | null; createdAt: string };
export type Member = { id: string; name: string; email: string; role: string; joinedAt: string; verified: boolean; twoFactor: boolean; lastSeenAt: string | null; staff: boolean };
export type AdminPayment = {
  reference: string; kind: 'checkout' | 'upgrade' | 'renewal'; plan: string; amountKobo: number; vatKobo: number; status: 'pending' | 'success' | 'failed' | 'abandoned';
  channel: string | null; failureReason: string | null; periodStart: string | null; periodEnd: string | null; createdAt: string; paidAt: string | null; by: string | null;
};
export type CustomerDetail = {
  customer: Customer;
  suspended: { at: string; note: string | null } | null;
  subscription: null | {
    plan: string; status: 'active' | 'past_due'; currentPeriodStart: string; currentPeriodEnd: string; paidThrough: string | null; cancelAtPeriodEnd: boolean; nextPlan: string | null;
    graceEndsAt: string | null; card: { brand: string | null; last4: string | null; exp: string | null } | null;
  };
  billingEmail: string | null;
  grant: { kind: 'trial' | 'agreement'; endsAt: string | null; since: string } | null;
  members: Member[];
  projects: { id: string; name: string; createdAt: string; lastScanAt: string | null; scans: number; openFindings: number }[];
  payments: AdminPayment[];
  notes: { id: string; body: string; author: string; authorId: string | null; createdAt: string }[];
  activity: StaffAction[];
};
export type StaffMember = { id: string; name: string; email: string; role: 'owner' | 'support' | 'finance'; verified: boolean; twoFactor: boolean; since: string | null; fixed: boolean };
