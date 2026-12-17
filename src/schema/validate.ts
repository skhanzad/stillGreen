import { readFileSync } from 'node:fs';
import { Ajv2020 } from 'ajv/dist/2020.js';
import type { ErrorObject, ValidateFunction } from 'ajv';

export const SCHEMA_URL = new URL('../../schema/audit-summary.schema.json', import.meta.url);

let validator: ValidateFunction | null = null;

function compile(): ValidateFunction {
  if (validator) return validator;
  const schema = JSON.parse(readFileSync(SCHEMA_URL, 'utf8')) as object;
  // `format` keywords are annotations here; we do not ship ajv-formats.
  const ajv = new Ajv2020({ allErrors: true, strict: true, validateFormats: false });
  validator = ajv.compile(schema);
  return validator;
}

export interface SchemaCheck {
  valid: boolean;
  errors: string[];
}

export function validateSummary(summary: unknown): SchemaCheck {
  const validate = compile();
  const valid = validate(summary) as boolean;
  const errors = (validate.errors ?? []).slice(0, 10).map((error: ErrorObject) => `${error.instancePath || '/'} ${error.message ?? 'is invalid'}`);
  return { valid, errors };
}
