import { NextRequest, NextResponse } from 'next/server';
import { getDb } from '@/lib/db';
import { cleanMaintenance, previewMaintenance } from '@/lib/local-asset-store';
import { requireAuth } from '@/lib/route-auth';

// 维护接口可以删除数据和文件，两个入口都要在路由内独立鉴权。
export async function GET(request: NextRequest) {
  const unauthorized = await requireAuth(request);
  if (unauthorized) return unauthorized;

  return NextResponse.json(await previewMaintenance(getDb()));
}

export async function POST(request: NextRequest) {
  const unauthorized = await requireAuth(request);
  if (unauthorized) return unauthorized;

  return NextResponse.json(await cleanMaintenance(getDb()));
}
