import type { Metadata } from 'next';
import { DocumentsIndex } from '@/components/documents/documents-index';

export const metadata: Metadata = { title: 'Pages' };

export default function Page() {
  return <DocumentsIndex />;
}
