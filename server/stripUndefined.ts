/**
 * Remove profundamente propriedades com valor `undefined` antes de gravar no Firestore,
 * preservando `null`, `0`, `false`, `""`, `Date`, `Buffer` e sentinels do Firestore (`FieldValue`).
 */
export function stripUndefined<T>(value: T): T {
  if (value === null || value === undefined || typeof value !== 'object') {
    return value;
  }
  if (Array.isArray(value)) {
    return value
      .filter((item) => item !== undefined)
      .map((item) => stripUndefined(item)) as unknown as T;
  }
  const proto = Object.getPrototypeOf(value);
  if (proto !== Object.prototype && proto !== null) {
    // Preserva Date, Buffer, FieldValue.serverTimestamp(), FieldValue.delete(), etc.
    return value;
  }
  const clean: Record<string, unknown> = {};
  for (const [key, val] of Object.entries(value as Record<string, unknown>)) {
    if (val !== undefined) {
      clean[key] = stripUndefined(val);
    }
  }
  return clean as T;
}
