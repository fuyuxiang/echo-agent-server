import { expect, it } from 'vitest'
import { fmtTokenCount } from './format'

it.each([
  [0, '0'],
  [110, '110'],
  [999, '999'],
  [1_000, '1K'],
  [150_878, '150.9K'],
  [150_988, '151K'],
  [999_950, '1M'],
  [101_200_000, '101.2M'],
  [1_250_000_000, '1.3B'],
])('formats %i Token as %s', (value, expected) => {
  expect(fmtTokenCount(value)).toBe(expected)
})
