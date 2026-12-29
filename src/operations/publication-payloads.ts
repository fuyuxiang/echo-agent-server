import { z } from 'zod'
export const DocumentPayload = z.object({
  title: z.string().min(1).max(500),
  // 会议纪要、问答结论这类文本直接内联,不走文件上传。
  text: z.string().min(1),
  sourceType: z.enum(['meeting', 'qa', 'md', 'txt']).default('meeting'),
  volatility: z.enum(['stable', 'volatile']).optional()
})
