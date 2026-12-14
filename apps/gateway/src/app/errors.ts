import type { FastifyRequest } from 'fastify';
import { parseStrictJson } from '@quorum-gate/core';

export class BadRequestError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'BadRequestError';
  }
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

export function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export function requiredString(value: unknown, name: string): string {
  if (typeof value !== 'string' || !value.trim()) {
    throw new BadRequestError(`${name} is required`);
  }
  return value;
}

export function jsonRpcError(
  id: unknown,
  code: number,
  message: string,
  data?: unknown,
): string {
  return JSON.stringify({
    jsonrpc: '2.0',
    id: id ?? null,
    error: { code, message, ...(data === undefined ? {} : { data }) },
  });
}

export function parseBody(request: FastifyRequest): unknown {
  if (typeof request.body !== 'string') {
    throw new BadRequestError('Request body must be valid JSON');
  }
  try {
    return parseStrictJson(request.body);
  } catch (error) {
    throw new BadRequestError(
      `Request body must be valid JSON: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
}
