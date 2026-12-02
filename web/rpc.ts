import { ToolError } from '../src/shared';

export async function call(action: string, args: unknown = {}): Promise<any> {
  const response = await fetch('/api/rpc', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ action, args, owner: '网页用户' }),
  });
  const result = await response.json();
  if (!result.ok) throw new ToolError(result.error.code, result.error.message);
  return result.result;
}
