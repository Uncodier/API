import { screenResponse } from '@/lib/canvas/assistant/http';
/** Read-only, reference-only lookup. No prompt, exposed URL parameters, workflow, or new admission. */
export async function POST(request:Request) {return screenResponse(request,true);}
