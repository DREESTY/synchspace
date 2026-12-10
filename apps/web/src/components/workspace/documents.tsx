import { FileText } from 'lucide-react';
import { EmptyState } from '@/components/ui/empty-state';
import { PageHeader } from '@/components/ui/page-header';

/** Navigation placeholder: documents are built in a later phase, so nothing here is interactive. */
export function DocumentsPage() {
  return (
    <div>
      <PageHeader title="Documents" />
      <EmptyState icon={FileText} title="Documents are coming in a later release">
        Collaborative documents aren&apos;t available yet. When they are, they&apos;ll live here,
        shared with everyone in this workspace.
      </EmptyState>
    </div>
  );
}
