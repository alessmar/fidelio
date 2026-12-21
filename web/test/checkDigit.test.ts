import { test } from 'node:test'
import assert from 'node:assert/strict'
import { checkDigitError } from '../src/checkDigit.ts'

test('valid retail numbers pass', () => {
  assert.equal(checkDigitError('4006381333931'), null) // EAN-13
  assert.equal(checkDigitError('036000291452'), null) // UPC-A
  assert.equal(checkDigitError('96385074'), null) // EAN-8
  assert.equal(checkDigitError(' 4006381333931 '), null) // spaces around are ignored
})

test('a wrong last digit is reported with the expected one', () => {
  assert.deepEqual(checkDigitError('4006381333932'), { kind: 'EAN-13', expected: 1 })
  assert.deepEqual(checkDigitError('036000291453'), { kind: 'UPC-A', expected: 2 })
  assert.deepEqual(checkDigitError('96385075'), { kind: 'EAN-8', expected: 4 })
})

test('numbers that are not a retail format are not checked', () => {
  assert.equal(checkDigitError('AB12CD34EF56'), null) // letters
  assert.equal(checkDigitError('1234567890'), null) // 10 digits
  assert.equal(checkDigitError('400638133393A'), null) // 13 characters, not all digits
  assert.equal(checkDigitError(''), null)
})
