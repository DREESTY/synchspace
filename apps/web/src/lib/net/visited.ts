/**
 * Routes this tab has opened. Next.js keeps their (data-free) route payload, so they can be opened
 * again without a network; any other route would make it load a document and leave the app.
 */
const visited = new Set<string>();

const pathOf = (href: string) => new URL(href, window.location.href).pathname;

export function recordVisited(pathname: string): void {
  visited.add(pathname);
}

export function canOpenOffline(href: string): boolean {
  return visited.has(pathOf(href));
}

export function forgetVisited(): void {
  visited.clear();
}
