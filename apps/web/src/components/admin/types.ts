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
  received: { totalKobo: number; vatKobo: number; payments: number; beforeKobo: number; refundedKobo: number };
  failedPayments: number;
  weeks: { week: string; n: number }[];
  attention: Customer[];
};
export type StaffAction = { id: number; by: string; action: string; orgId: string | null; orgName: string | null; reason: string | null; meta: Record<string, unknown> | null; createdAt: string };
export type Member = { id: string; name: string; email: string; role: string; joinedAt: string; verified: boolean; twoFactor: boolean; lastSeenAt: string | null; staff: boolean };
export type AdminPayment = {
  reference: string; kind: 'checkout' | 'upgrade' | 'renewal' | 'invoice'; plan: string; amountKobo: number; vatKobo: number; discountKobo: number; refundedKobo: number; status: 'pending' | 'success' | 'failed' | 'abandoned';
  channel: string | null; failureReason: string | null; periodStart: string | null; periodEnd: string | null; createdAt: string; paidAt: string | null; by: string | null;
};
export type Refund = { id: string; reference: string; amountKobo: number; status: 'sending' | 'pending' | 'processing' | 'needs_attention' | 'processed' | 'failed'; method: 'paystack' | 'bank'; failureReason: string | null; createdAt: string; processedAt: string | null; by: string | null };
export type StaffInvoice = {
  id: string; number: string; orgId: string | null; customer: string; email: string; plan: string; months: number; totalKobo: number; vatKobo: number; status: 'open' | 'paid' | 'void';
  dueAt: string; paidAt: string | null; sentAt: string | null; createdAt: string; url: string;
};
export type DiscountCode = {
  id: string; code: string; percentOff: number | null; amountOffKobo: number | null; plan: string | null; months: number | null; maxUses: number | null; expiresAt: string | null; endedAt: string | null;
  createdAt: string; by: string | null; uses: number; givenKobo: number;
};
export type Company = { legalName: string; address: string; taxId: string; bankName: string; accountName: string; accountNumber: string; updatedAt: string };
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
  refunds: Refund[];
  invoices: StaffInvoice[];
  discount: null | { code: string; percentOff: number | null; amountOffKobo: number | null; monthsLeft: number | null };
  notes: { id: string; body: string; author: string; authorId: string | null; createdAt: string }[];
  activity: StaffAction[];
};
export type StaffMember = { id: string; name: string; email: string; role: 'owner' | 'support' | 'finance'; verified: boolean; twoFactor: boolean; since: string | null; fixed: boolean };
