export const arkAgentPlanBaseUrl = 'https://ark.cn-beijing.volces.com/api/plan/v3'

export const arkAgentPlanModels = [
  { id: 'deepseek-v4-flash', upstreamId: 'deepseek-v4-flash' },
  { id: 'minimax-m4', upstreamId: 'minimax-m4' },
  { id: 'glm-5.4', upstreamId: 'glm-5.4' },
  { id: 'glm-5.3', upstreamId: 'glm-5.3-flash' },
  { id: 'doubao-seed-2.1-pro', upstreamId: 'doubao-seed-2.1-pro' },
  { id: 'deepseek-v4.1-flash-1214', upstreamId: 'deepseek-v4.1-flash-1214' },
  { id: 'kimi-k3', upstreamId: 'kimi-k3.1-pro' }
] as const

export const arkAgentPlanDefaultModel = arkAgentPlanModels[0].upstreamId
export const arkAgentPlanContextWindow = 1_000_000

export function isArkAgentPlanBaseUrl(value: string | null | undefined): boolean {
  if (!value) return false
  try {
    return new URL(value.trim()).href.replace(/\/+$/, '') === arkAgentPlanBaseUrl
  } catch {
    return false
  }
}
