import type { Metadata } from 'next';
import { DeletedWorkspaces } from '@/components/workspace/deleted-workspaces';

export const metadata: Metadata = { title: 'Deleted workspaces' };

export default function DeletedWorkspacesPage() {
  return <DeletedWorkspaces />;
}
