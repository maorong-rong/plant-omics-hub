export function validateProbe(payload: unknown): void {
  if (!payload || typeof payload !== 'object' || !('service' in payload) || payload.service !== 'plantomicsdb'
    || !('status' in payload) || payload.status !== 'ok' || !('db' in payload) || payload.db !== 'ok'
    || 'error' in payload) {
    throw new Error('plantomicsdb /health 身份或数据库状态异常');
  }
}
