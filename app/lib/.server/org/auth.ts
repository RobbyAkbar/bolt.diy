export type Role = 'admin' | 'developer' | 'business';

export type SessionUser = {
  userId: string;
  subject: string;
  name: string;
  email: string | null;
  role: Role;
  groups: string[];
};
