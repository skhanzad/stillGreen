import { readFileSync } from 'node:fs';
import { Ajv2020 } from 'ajv/dist/2020.js';
import type { ErrorObject, ValidateFunction } from 'ajv';

import { COMPARE_SCHEMA_PATH, SCHEMA_PATH } from '../paths.ts';

export { COMPARE_SCHEMA_PATH, SCHEMA_PATH };

const validators = new Map<string, ValidateFunction>();

function compile(path: string = SCHEMA_PATH): ValidateFunction {
  const cached = validators.get(path);
  if (cached) return cached;
  const schema = JSON.parse(readFileSync(path, 'utf8')) as object;
  // `format` keywords are annotations here; we do not ship ajv-formats.
  const ajv = new Ajv2020({ allErrors: true, strict: true, validateFormats: false });
  const validator = ajv.compile(schema);
  validators.set(path, validator);
  return validator;
}

export interface SchemaCheck {
  valid: boolean;
  errors: string[];
}

function check(validate: ValidateFunction, summary: unknown): SchemaCheck {
  const valid = validate(summary) as boolean;
  const errors = (validate.errors ?? []).slice(0, 10).map((error: ErrorObject) => `${error.instancePath || '/'} ${error.message ?? 'is invalid'}`);
  return { valid, errors };
}

export function validateSummary(summary: unknown): SchemaCheck {
  return check(compile(SCHEMA_PATH), summary);
}

/** pw-audit compare has its own schema and version line. */
export function validateCompareSummary(summary: unknown): SchemaCheck {
  return check(compile(COMPARE_SCHEMA_PATH), summary);
}
