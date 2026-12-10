import type { ReactNode } from 'react';
import { WorkspaceSettingsLayout } from '@/components/workspace/settings/layout';

export default function Layout({ children }: { children: ReactNode }) {
  return <WorkspaceSettingsLayout>{children}</WorkspaceSettingsLayout>;
}
