import { readFileSync } from 'node:fs';
import { PACKAGE_JSON_PATH } from './paths.ts';

const packageJson = JSON.parse(readFileSync(PACKAGE_JSON_PATH, 'utf8')) as {
  name: string;
  version: string;
};

export const TOOL_NAME: string = packageJson.name;
export const TOOL_VERSION: string = packageJson.version;
