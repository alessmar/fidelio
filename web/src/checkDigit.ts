const RETAIL: Record<number, string> = { 13: 'EAN-13', 12: 'UPC-A', 8: 'EAN-8' }

/**
 * For a number that has the length and digits of a retail barcode (EAN-13, UPC-A, EAN-8) but whose last digit is not
 * its GS1 check digit: the barcode it looks like and the digit expected. Otherwise null: the number is valid, or it is
 * not one of these formats, so there is nothing to check.
 */
export function checkDigitError(code: string): { kind: string; expected: number } | null {
  const digits = code.trim()
  const kind = RETAIL[digits.length]
  if (!kind || !/^\d+$/.test(digits)) return null
  // From the rightmost digit before the check digit, weights 3, 1, 3, ...
  const sum = [...digits.slice(0, -1)].reverse().reduce((s, d, i) => s + Number(d) * (i % 2 ? 1 : 3), 0)
  const expected = (10 - (sum % 10)) % 10
  return expected === Number(digits.at(-1)) ? null : { kind, expected }
}
