import type { Metadata } from 'next';
import { MembersPage } from '@/components/workspace/members';

export const metadata: Metadata = { title: 'Members' };

export default function Page() {
  return <MembersPage />;
}
