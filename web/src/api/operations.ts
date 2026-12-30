import client from './client';
import type { ModelTarget, ConnectionCheck } from '../types';

export interface UsageRanking {
    userId: string | null;
    username: string | null;
    displayName: string | null;
    userDeleted: number;
    departmentName: string | null;
    totalTokens: number;
    calls: number;
}

export interface UsageDay { day: string; calls: number; knownCalls: number; totalTokens: number }

export interface WorkspaceUsage {
    summary: { calls: number; totalTokens: number };
    coverage: { known: number };
    activity: { activeUsers: number; totalUsers: number };
    rankings: UsageRanking[];
    departments: { departmentId: string; name: string; totalTokens: number; activeUsers: number }[];
    trend: UsageDay[];
    updatedAt: number;
}

export const getUsage = (params: Record<string, unknown>): Promise<any> => client.get('/api/v1/usage', { params });
export const exportUsage = (params: Record<string, unknown>): Promise<Blob> => client.get('/api/v1/usage/export', { params, responseType: 'blob' });
export const getKeys = (userId?:string): Promise<any> => client.get('/api/v1/api-keys',{params:{userId}});
export const createKey = (body: unknown): Promise<any> => client.post('/api/v1/api-keys', body);
export const revokeKey = (id: string): Promise<any> => client.post(`/api/v1/api-keys/${id}/revoke`);
export const getQuotas = (): Promise<any[]> => client.get('/api/v1/quotas');
export const putQuota = (id: string, body: unknown): Promise<any> => client.put(`/api/v1/quotas/${id}`, body);
export const deleteQuota = (id: string): Promise<any> => client.delete(`/api/v1/quotas/${id}`);
export const getGatewaySettings = (): Promise<any> => client.get('/api/v1/gateway/settings');
export const putGatewaySettings = (body: unknown): Promise<any> => client.put('/api/v1/gateway/settings', body);
export const testModel = (target: ModelTarget, draft?: Record<string, unknown>): Promise<ConnectionCheck> =>
    client.post('/api/v1/admin/model-config/test', { target, draft });
export const testDocuments = (model: string, revision: number): Promise<unknown> =>
    client.post('/api/v1/admin/model-config/test-documents', { model, revision });
export interface ProcessingJob {
    id: string;
    docId: string;
    title: string;
    stage: string;
    state: 'queued' | 'running' | 'failed' | 'done';
    attempts: number;
    lastError: string | null;
    updatedAt: number;
}

export const getJobs = (params: { page: number; state?: ProcessingJob['state'] }): Promise<{ items: ProcessingJob[]; total: number }> => client.get('/api/v1/admin/jobs', { params });
export const retryJob = (id: string): Promise<any> => client.post(`/api/v1/admin/jobs/${id}/retry`);
export const getDevices = (): Promise<any> => client.get('/api/v1/admin/devices');
export const revokeDevice = (userId: string, deviceId: string): Promise<any> => client.post('/api/v1/admin/devices/revoke', { userId, deviceId });
export const getSkills = (): Promise<any[]> => client.get('/api/v1/admin/skills');
export const getSkillVersions = (id: string): Promise<any[]> => client.get(`/api/v1/admin/skills/${id}/versions`);
export const disableSkill = (id: string, note: string): Promise<any> => client.post(`/api/v1/admin/skills/${id}/disable`, { note });
export const rollbackSkill = (id: string, versionId: string, note: string): Promise<any> => client.post(`/api/v1/admin/skills/${id}/rollback`, { versionId, note });
export const reconcile = (id: string, body: unknown): Promise<any> => client.post(`/api/v1/admin/usage/${id}/reconcile`, body);
export const getDocVersions = (id: string): Promise<any> => client.get(`/api/v1/docs/${id}/versions`);
export const uploadVersion = (id: string, file: File): Promise<any> => { const form = new FormData(); form.append('file', file); return client.post(`/api/v1/docs/${id}/new-version`, form); };
export const patchGroup = (id: string, body: unknown): Promise<any> => client.patch(`/api/v1/admin/groups/${id}`, body);
export const deleteGroup = (id: string): Promise<any> => client.delete(`/api/v1/admin/groups/${id}`);
export const getConfigHistory = (): Promise<any[]> => client.get('/api/v1/admin/model-config/history');
export const rollbackConfig = (id: string): Promise<any> => client.post(`/api/v1/admin/model-config/history/${id}/restore`);
export interface SlideRenderHealth {
    status: 'checking' | 'ready' | 'unavailable' | 'disabled';
    code: string;
    message: string;
    checkedAt: number | null;
}

export const checkSlideRender = (): Promise<SlideRenderHealth> =>
    client.post('/api/v1/admin/slide-render/check', {}, { timeout: 45000 });
export const checkWordRender = (): Promise<SlideRenderHealth> =>
    client.post('/api/v1/admin/word-render/check', {}, { timeout: 45000 });
export const checkDocumentParser = (): Promise<SlideRenderHealth> =>
    client.post('/api/v1/admin/document-parse/check', {}, { timeout: 45000 });
export const getSystem = (): Promise<any> => client.get('/api/v1/admin/system');
export const backupSystem = (): Promise<Blob> => client.post('/api/v1/admin/system/backup', {}, { responseType: 'blob' });
export function downloadBlob(blob: Blob, name: string): void { const url = URL.createObjectURL(blob); const a = document.createElement('a'); a.href = url; a.download = name; a.click(); setTimeout(() => URL.revokeObjectURL(url), 1000); }
