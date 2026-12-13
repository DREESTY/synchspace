import type { Metadata } from 'next';
import { GeneralSettings } from '@/components/workspace/settings/general';
import { StorageSettings } from '@/components/workspace/settings/storage';

export const metadata: Metadata = { title: 'General settings' };

export default function Page() {
  return (
    <div className="space-y-6">
      <GeneralSettings />
      <StorageSettings />
    </div>
  );
}
