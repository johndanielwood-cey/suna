/**
 * Normalize optional usage-attribution references supplied at session creation.
 * `origin_ref` is retained as a legacy alias for `end_user_ref`.
 */
export function resolveEndUserRef(body: Record<string, unknown>):
  | { ok: true; value: string | null }
  | { ok: false; code: string; message: string } {
  const rawEndUser = body.end_user_ref;
  const rawOrigin = body.origin_ref;
  const valid = (value: unknown) => value === undefined || value === null || typeof value === 'string';
  if (!valid(rawEndUser) || !valid(rawOrigin)) {
    return { ok: false, code: 'INVALID_END_USER_REF', message: 'end_user_ref and origin_ref must be strings' };
  }
  const endUser = typeof rawEndUser === 'string' ? rawEndUser.trim() : '';
  const origin = typeof rawOrigin === 'string' ? rawOrigin.trim() : '';
  if (endUser && origin && endUser !== origin) {
    return { ok: false, code: 'END_USER_REF_CONFLICT', message: 'end_user_ref and origin_ref must match when both are provided' };
  }
  return { ok: true, value: endUser || origin || null };
}
