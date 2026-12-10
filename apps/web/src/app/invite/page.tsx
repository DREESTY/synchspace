import type { Metadata } from 'next';
import { InviteAcceptance } from '@/components/workspace/invite-acceptance';

export const metadata: Metadata = { title: 'Invitation' };

export default function InvitePage() {
  return <InviteAcceptance />;
}
