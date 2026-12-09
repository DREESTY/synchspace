import type { Metadata } from 'next';
import { AppHome } from '@/components/app/home';

export const metadata: Metadata = { title: 'Home' };

export default function AppPage() {
  return <AppHome />;
}
