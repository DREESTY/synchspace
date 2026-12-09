import type { FieldValues, Path, UseFormSetError } from 'react-hook-form';
import { ApiError, fieldMessage } from './api/errors';

/**
 * Applies server field errors to a react-hook-form instance. `fieldMap` renames server fields
 * (e.g. the password policy always reports `password`). Returns true if any field was set.
 */
export function applyServerErrors<T extends FieldValues>(
  err: unknown,
  setError: UseFormSetError<T>,
  fields: readonly Path<T>[],
  fieldMap: Partial<Record<string, Path<T>>> = {},
): boolean {
  if (!(err instanceof ApiError) || err.errors.length === 0) return false;
  let applied = false;
  let first = true;
  for (const e of err.errors) {
    const name = (fieldMap[e.field] ?? e.field) as Path<T>;
    if (!fields.includes(name)) continue;
    setError(name, { type: 'server', message: fieldMessage(e.message) }, { shouldFocus: first });
    first = false;
    applied = true;
  }
  return applied;
}
