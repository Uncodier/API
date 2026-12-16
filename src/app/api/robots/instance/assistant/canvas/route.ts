import type { NextRequest } from 'next/server';
import { POST as ordinaryAsk } from '../route';

// A web client with a pinned target must not silently fall back to an older API.
export const maxDuration = 800;
export function POST(request: NextRequest) { return ordinaryAsk(request); }
