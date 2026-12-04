import { proxyMemberPropertyApi } from "@/lib/workspace-proxy";

export const dynamic = "force-dynamic";

export const GET = (request: Request) => proxyMemberPropertyApi(request);
export const POST = (request: Request) => proxyMemberPropertyApi(request);
