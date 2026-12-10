import type { Metadata } from 'next';
import { ActivityPage } from '@/components/workspace/activity';

export const metadata: Metadata = { title: 'Activity' };

export default function Page() {
  return <ActivityPage />;
}
