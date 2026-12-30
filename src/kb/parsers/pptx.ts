import type { Parser } from './types.js'
import { readPresentation } from '../../documents/core/readers/pptx.js'
export * from '../../documents/core/readers/pptx.js'

export const pptxParser: Parser = {
  sourceType: 'pptx',
  async parse(buf) {
    return (await readPresentation(buf)).units
  }
}
