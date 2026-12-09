import type { Metadata } from 'next';
import { ProfileSettings } from '@/components/settings/profile-form';

export const metadata: Metadata = { title: 'Profile settings' };

export default function ProfileSettingsPage() {
  return <ProfileSettings />;
}
