/** Classification only. Availability, arguments and permissions are checked at dispatch. */
export function canvasOperation(name: string) {
  if (name === 'write_on_canvas') return 'write';
  if (name === 'prepare_canvas_asset') return 'asset';
  if (name === 'transcribe_canvas_video') return 'audio';
  return 'read';
}

export function canvasEffects(name: string) {
  const operation = canvasOperation(name);
  return { effect: operation === 'read' ? 'read' as const : 'write' as const, requestOperation: () => operation };
}
