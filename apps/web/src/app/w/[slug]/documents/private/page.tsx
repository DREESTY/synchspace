import type { Metadata } from 'next';
import { PrivatePages } from '@/components/documents/private-pages';

export const metadata: Metadata = { title: 'Private pages' };

export default function Page() {
  return <PrivatePages />;
}
