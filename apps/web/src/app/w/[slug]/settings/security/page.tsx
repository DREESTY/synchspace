import type { Metadata } from 'next';
import { SecuritySettings } from '@/components/workspace/settings/security';

export const metadata: Metadata = { title: 'Security settings' };

export default function Page() {
  return <SecuritySettings />;
}
