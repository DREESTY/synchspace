import type { Metadata } from 'next';
import { MemberSettings } from '@/components/workspace/settings/members';

export const metadata: Metadata = { title: 'Member settings' };

export default function Page() {
  return <MemberSettings />;
}
