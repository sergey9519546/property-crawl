import { proxyPropertyApi } from '@/lib/property-api';
import { proxyPrivatePropertyApi } from '@/lib/workspace-proxy';
import { readWorkspaceSession } from '@/lib/workspace-session';

export const maxDuration = 60;

export const GET = (request: Request) => {
  const url = new URL(request.url);
  if (url.searchParams.has('snapshotId')) {
    return proxyPrivatePropertyApi(request);
  }
  if (readWorkspaceSession(request).authenticated) {
    return proxyPrivatePropertyApi(request, { permission: 'canViewWorkspace' });
  }
  return proxyPropertyApi(request);
};
export const POST = (request: Request) => proxyPrivatePropertyApi(request);
