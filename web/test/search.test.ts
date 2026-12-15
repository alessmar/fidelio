import { test } from 'node:test'
import assert from 'node:assert/strict'
import { search, typos } from '../src/search.ts'

test('exact, accent-free and case-free matches have no typos', () => {
  assert.equal(typos('Tigotà', 'tigota'), 0)
  assert.equal(typos('Pam Panorama', 'PANO'), 0)
  assert.equal(typos('Coop', ''), 0)
})

test('a few wrong, missing or extra letters still match', () => {
  assert.equal(typos('Esselunga', 'eselunga'), 1) // missing
  assert.equal(typos('Esselunga', 'esselunda'), 1) // wrong
  assert.equal(typos('Eurospin', 'eurosspin'), 1) // extra
  assert.equal(typos('Decathlon', 'decatlhon'), 1) // swapped
  assert.equal(typos('Conte Scarpe e Moda', 'scrape'), 1) // swapped, inside the name
})

test('short queries must be exact, and too many typos do not match', () => {
  assert.equal(typos('Lidl', 'lid'), 0)
  assert.equal(typos('Lidl', 'lix'), undefined)
  assert.equal(typos('Esselunga', 'conad'), undefined)
})

test('results come closest first, keeping the original order among equals', () => {
  const names = ['Eurospin', 'Esselunga', 'Euronics']
  assert.deepEqual(search(names, 'euro', (s) => s), ['Eurospin', 'Euronics'])
  assert.deepEqual(search(names, 'esselunga', (s) => s), ['Esselunga'])
  assert.deepEqual(search(names, 'eurospn', (s) => s), ['Eurospin', 'Euronics']) // 1 typo, then 2
})
