import { screenResponse } from '@/lib/canvas/assistant/http';
export const maxDuration=180;
export async function POST(request:Request) {return screenResponse(request,false);}
