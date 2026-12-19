/** The old Meta Cloud transport has no tenant-bound outbound credential.
 * Do not infer a sender from conversation IDs, body fields or environment defaults. */
export function POST() {
  return Response.json({ success: false, error: 'Use the authenticated site channel delivery API.' },
    { status: 410, headers: { 'Cache-Control': 'no-store' } });
}
