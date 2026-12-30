import { ERGO_API_OPERATIONS, ERGO_API_SPEC, findErgoApiOperation } from './ergo-api-catalogue';

describe('Ergo API catalogue', () => {
  it('pins the source specification and includes only supported deterministic operations', () => {
    expect(ERGO_API_SPEC).toEqual({
      version: '6.0.9',
      openApiVersion: '3.0.2',
      sourceRevision: 'cf631e4c6abc6a50a559964272ee7e603cc2b12b',
    });
    expect(ERGO_API_OPERATIONS).toHaveLength(67);
    expect(ERGO_API_OPERATIONS.filter((operation) => operation.executionMode === 'forward')).toHaveLength(2);
    expect(ERGO_API_OPERATIONS.some((operation) => operation.path.startsWith('/scan'))).toBe(false);
    expect(findErgoApiOperation('GET', '/blocks')).toMatchObject({
      operationId: 'getHeaderIds',
      executionMode: 'quorum',
    });
    expect(findErgoApiOperation('POST', '/transactions')).toMatchObject({
      operationId: expect.any(String),
      executionMode: 'forward',
    });
  });

  it('preserves method/path distinctions and explicit request metadata', () => {
    const operationKeys = ERGO_API_OPERATIONS.map(({ method, path }) => `${method} ${path}`);
    expect(new Set(operationKeys).size).toBe(operationKeys.length);
    expect(
      ERGO_API_OPERATIONS.every(
        (operation) =>
          operation.description.length > 0 &&
          operation.path.startsWith('/') &&
          operation.pathParameters.every((parameter) => parameter.in === 'path') &&
          operation.queryParameters.every((parameter) => parameter.in === 'query'),
      ),
    ).toBe(true);
  });
});
