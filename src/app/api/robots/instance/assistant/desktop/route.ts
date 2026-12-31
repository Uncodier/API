import type { NextRequest } from 'next/server';
import { POST as assistant } from '../route';

export const maxDuration = 800;
export async function POST(request:NextRequest) {
  return assistant(request);
}