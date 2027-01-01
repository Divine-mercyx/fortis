export type Org = { id: string; name: string; slug: string; plan: string; planName: string; role: string; suspended?: { at: string; note: string | null } };
export type User = { id: string; email: string; name: string; twoFactorEnabled?: boolean; emailVerified?: boolean; canVerifyEmail?: boolean };
/** Fortis staff only: their role, and what they still have to set up before the admin area opens. */
export type StaffAccess = { role: 'owner' | 'support' | 'finance'; needs: ('email' | '2fa')[]; can: ('view' | 'notes' | 'details' | 'plans' | 'suspend' | 'money' | 'company' | 'banners' | 'emails' | 'staff')[] };
export type Me = { user: User; orgs: Org[]; staff?: StaffAccess };

export type FindingRow = {
  id: string;
  projectId: string;
  projectName: string;
  ruleId: string;
  kind?: 'code' | 'dast' | 'access' | 'exposure';
  targetId?: string | null;
  severity: string;
  title: string;
  file: string;
  line: number | null;
  status: string;
  /** Leaked keys checked with `fortis scan --verify`; null when never checked. */
  secretStatus?: 'live' | 'revoked' | 'unknown' | null;
  firstSeenAt: string;
  lastSeenAt: string;
  fixedAt: string | null;
};

export type ScanRow = {
  id: string;
  projectId: string;
  projectName: string;
  trigger: string;
  kind?: 'code' | 'dast' | 'access' | 'exposure';
  dastMode?: 'baseline' | 'full' | null;
  scope: string;
  branch: string | null;
  commit: string | null;
  findingsCount: number;
  newCount: number;
  fixedCount: number;
  reopenedCount: number;
  durationMs: number | null;
  createdAt: string;
};

export type ProjectRow = {
  id: string;
  name: string;
  slug: string;
  repoUrl: string | null;
  createdAt: string;
  openFindings: number;
  openCritical: number;
  lastScanAt: string | null;
};
