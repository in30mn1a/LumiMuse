import type { NextRequest } from 'next/server';
import { loadSettings } from '@/lib/settings';
import { handleImageGeneration } from './handler';

export async function POST(request: NextRequest) {
  return handleImageGeneration(request, () => loadSettings().image_gen);
}
