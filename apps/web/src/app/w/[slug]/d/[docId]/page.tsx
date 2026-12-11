import type { Metadata } from 'next';
import { DocumentView } from '@/components/documents/document-view';

// The title is not put in <title>: it is the page's own data, loaded client-side with access checks.
export const metadata: Metadata = { title: 'Page' };

export default async function Page({ params }: { params: Promise<{ docId: string }> }) {
  const { docId } = await params;
  return <DocumentView documentId={docId} />;
}
