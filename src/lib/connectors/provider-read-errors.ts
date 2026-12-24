import { ConnectorError } from './types';

export function unsupportedAction(): never {
  throw new ConnectorError('TOOL_UNREVIEWED', 'This catalogue action is not verified for bounded instance reads. Choose another action or use the provider directly.', 403);
}
export function unsupportedSchema(): never {
  throw new ConnectorError('SCHEMA_UNSUPPORTED', 'This action cannot be projected to a bounded read contract. Choose another action.', 409);
}
export function unsupportedScopes(): never {
  throw new ConnectorError('CONNECTOR_SCOPE_UNSUPPORTED', 'Read-only authority could not be verified. Use a dedicated resource-scoped connection or the provider directly.', 409);
}