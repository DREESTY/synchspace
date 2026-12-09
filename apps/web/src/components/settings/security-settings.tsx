'use client';

import { useRef } from 'react';
import { ChangeEmail } from './change-email';
import { ChangePassword } from './change-password';
import { Sessions, type SessionsHandle } from './sessions';

export function SecuritySettings() {
  const sessions = useRef<SessionsHandle>(null);
  return (
    <>
      <ChangePassword onChanged={() => sessions.current?.reload()} />
      <ChangeEmail />
      <Sessions ref={sessions} />
    </>
  );
}
