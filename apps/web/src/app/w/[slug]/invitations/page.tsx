import type { Metadata } from 'next';
import { InvitationsPage } from '@/components/workspace/invitations';

export const metadata: Metadata = { title: 'Invitations' };

export default function Page() {
  return <InvitationsPage />;
}
