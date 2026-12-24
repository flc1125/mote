// A single UTF-8 byte may use six JSON bytes (a Unicode escape). Cap
// transport separately and check the decoded file again in the publisher.
export async function readMessage(
  request: Request,
  limit: number,
  onSize?: (bytes: number) => void,
): Promise<unknown> {
  if (!request.body) throw new Error('Missing body');
  if (Number(request.headers.get('Content-Length')) > limit) return undefined;
  const reader = request.body.getReader();
  const decoder = new TextDecoder('utf-8', { fatal: true });
  let total = 0;
  let text = '';
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > limit) {
      await reader.cancel();
      return undefined;
    }
    text += decoder.decode(value, { stream: true });
  }
  onSize?.(total);
  return JSON.parse(text + decoder.decode());
}
