import { useEffect, useState } from 'react';
import type { FieldPath, FieldValues, UseFormSetFocus } from 'react-hook-form';

/**
 * Focus a field once the form is no longer busy. Inputs are disabled while a request runs, so
 * `setError(..., { shouldFocus: true })` from a failed request cannot move focus by itself.
 */
export function useFocusWhenIdle<T extends FieldValues>(
  setFocus: UseFormSetFocus<T>,
  busy: boolean,
) {
  const [field, setField] = useState<FieldPath<T> | null>(null);
  useEffect(() => {
    if (field && !busy) {
      setFocus(field);
      setField(null);
    }
  }, [field, busy, setFocus]);
  return setField;
}
