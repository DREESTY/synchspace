import type { Metadata } from 'next';
import { TemplatesPage } from '@/components/documents/templates-page';

export const metadata: Metadata = { title: 'Templates' };

export default function Page() {
  return <TemplatesPage />;
}
