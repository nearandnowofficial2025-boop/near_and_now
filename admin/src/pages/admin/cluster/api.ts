/** Calls and response types for the Cluster page (backend: clusters.controller.ts). */
import { getAdminToken } from '../../../services/adminSession';
import type { Boundary, ClusterRegion, ClusterStore, StoreMove } from '../../../utils/clusterGeo';

const API_BASE = import.meta.env.VITE_API_URL || '';

export async function call<T>(path: string, method: 'GET' | 'POST' | 'PUT' | 'PATCH' = 'GET', body?: unknown): Promise<T> {
  const token = getAdminToken() || '';
  const res = await fetch(`${API_BASE}${path}`, {
    method,
    headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const json = await res.json().catch(() => ({}));
  if (!res.ok || !json.success) throw new Error(json.error || 'Request failed');
  return json as T;
}

export const errorMessage = (err: unknown, fallback: string) => (err instanceof Error && err.message ? err.message : fallback);

export type ClusterData = {
  today: string;
  tomorrow: string;
  migration_ready: boolean;
  palette: string[];
  regions: ClusterRegion[];
  stores: ClusterStore[];
  pending_moves: StoreMove[];
};

export type ClusterChange = { region_id: string; valid_from: string; moves: StoreMove[] };

export type RegionFields = {
  name: string;
  nickname: string;
  color: string;
  tags: string[];
  notes: string;
};

export const getClusters = () => call<ClusterData>('/api/admin/clusters');

export const createCluster = (body: RegionFields & { boundary: Boundary | null; boundary_source: 'pincode' | 'manual'; pincodes: string[] }) =>
  call<ClusterChange>('/api/admin/clusters', 'POST', body);

export const updateCluster = (
  id: string,
  body: Partial<RegionFields> & { boundary?: Boundary | null; boundary_source?: 'pincode' | 'manual'; pincodes?: string[] }
) => call<ClusterChange>(`/api/admin/clusters/${id}`, 'PATCH', body);

export const archiveCluster = (id: string) => call<ClusterChange>(`/api/admin/clusters/${id}/archive`, 'POST');
export const restoreCluster = (id: string) => call<ClusterChange>(`/api/admin/clusters/${id}/restore`, 'POST');
export const syncClusters = () => call<{ valid_from: string; moves: StoreMove[] }>('/api/admin/clusters/sync', 'POST');
