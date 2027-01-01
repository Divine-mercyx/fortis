'use client';

import { useEffect, useState } from 'react';

/** The token from an emailed link's #fragment, taken out of the address bar and history. Undefined while reading, null when missing. */
export function useLinkToken(): string | null | undefined {
  const [token, setToken] = useState<string | null | undefined>(undefined);
  useEffect(() => {
    const found = new URLSearchParams(window.location.hash.slice(1)).get('token');
    if (found) window.history.replaceState(null, '', window.location.pathname);
    // Effects run twice in development: keep the token from the first run.
    setToken((t) => found ?? t ?? null);
  }, []);
  return token;
}
