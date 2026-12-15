import { screenResponse } from '@/lib/canvas/assistant/http';
/** Actor and exact host only. Does not load prompts or enter the execution path. */
export async function POST(request:Request) {return screenResponse(request,'history');}
