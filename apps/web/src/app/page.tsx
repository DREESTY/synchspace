import Link from 'next/link';
import { HomeActions } from '@/components/home-actions';
import { Logo } from '@/components/logo';

export default function LandingPage() {
  return (
    <div className="flex min-h-screen flex-col">
      <header className="mx-auto flex w-full max-w-6xl items-center justify-between px-4 py-5 sm:px-6">
        <Logo />
        <Link href="/status" className="text-sm text-muted-foreground hover:text-foreground">
          System status
        </Link>
      </header>
      <main
        id="main"
        className="mx-auto flex w-full max-w-3xl flex-1 flex-col items-center justify-center px-4 pb-24 text-center sm:px-6"
      >
        <h1 className="text-4xl font-semibold tracking-tight sm:text-5xl">
          Work together, in real time.
        </h1>
        <p className="mt-4 max-w-xl text-base text-muted-foreground sm:text-lg">
          Documents, tasks and projects your whole team can edit at once, even offline.
        </p>
        <HomeActions />
      </main>
    </div>
  );
}
