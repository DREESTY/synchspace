'use client';

import { useEffect, useRef, useState } from 'react';
import { takeFragmentToken } from './fragment-token';

/**
 * The `#token=` value, read once per mount. React StrictMode re-runs effects in development;
 * the ref keeps the first read (the fragment is already removed by then).
 * `undefined` = not read yet, `null` = no token in the link, '' = malformed.
 */
export function useFragmentToken(): string | null | undefined {
  const read = useRef<string | null | undefined>(undefined);
  const [token, setToken] = useState<string | null | undefined>(undefined);
  useEffect(() => {
    if (read.current === undefined) read.current = takeFragmentToken();
    setToken(read.current);
  }, []);
  return token;
}
