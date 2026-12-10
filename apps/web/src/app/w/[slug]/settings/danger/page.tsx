import type { Metadata } from 'next';
import { DangerZone } from '@/components/workspace/settings/danger';

export const metadata: Metadata = { title: 'Danger zone' };

export default function Page() {
  return <DangerZone />;
}
