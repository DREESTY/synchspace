import { clearRateLimits } from './services';

export default function globalSetup(): void {
  clearRateLimits();
}
