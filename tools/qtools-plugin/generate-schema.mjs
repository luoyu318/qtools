import fs from 'node:fs/promises';
import { V1_PERMISSIONS, V2_PERMISSIONS } from './lib.mjs';

const base = JSON.parse(await fs.readFile(new URL('../../docs/schemas/qtools-plugin-v1.schema.json', import.meta.url), 'utf8'));
base.description = 'Implemented Qtools plugin manifest v1: text-only context and the original five permissions.';
base.$defs.permission.properties.id.enum = [...V1_PERMISSIONS];
base.$defs.acceptedContext.properties.image = { const: false };
base.$defs.acceptedContext.properties.fileExtensions.maxItems = 0;
base.$defs.acceptedContext.properties.textMimeTypes.items.pattern = '^[a-zA-Z0-9!#$&^_.+-]+/(?:[a-zA-Z0-9!#$&^_.+-]+|\\*)$';
base.$defs.packagePath.pattern = '^(?!/)(?!.*(?:^|/)(?:\\.\\.?|(?:CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])(?:\\.[^/]*)?)(?:/|$))(?!.*(?:\\.|/)$)(?!.*//)[A-Za-z0-9._/-]+$';
await fs.writeFile(new URL('../../docs/schemas/qtools-plugin-v1.schema.json', import.meta.url), JSON.stringify(base, null, 2) + '\n');
const v2 = structuredClone(base);
v2.$id = 'urn:qtools:plugin:manifest:2';
v2.title = 'Qtools Plugin Manifest v2';
v2.description = 'Qtools 0.2.0 manifest. Permission declarations never replace scoped runtime grants.';
v2.properties.manifestVersion.const = 2;
v2.properties.permissions.maxItems = 32;
v2.properties.data = {
  type: 'object', additionalProperties: false, required: ['version'],
  properties: {
    version: { type: 'integer', minimum: 1, maximum: 2147483647 },
    compatibleVersions: { type: 'array', maxItems: 32, uniqueItems: true, items: { type: 'integer', minimum: 1, maximum: 2147483647 } },
  },
};
v2.allOf = [{ if: { required: ['data'] }, then: { required: ['permissions'], properties: { permissions: { contains: { type: 'object', required: ['id'], properties: { id: { const: 'storage' } } } } } } }];
v2.$defs.permission.properties.id.enum = [...V2_PERMISSIONS];
v2.$defs.acceptedContext.properties.image = { type: 'boolean' };
v2.$defs.acceptedContext.properties.fileExtensions.maxItems = 24;
await fs.writeFile(new URL('../../docs/schemas/qtools-plugin-v2.schema.json', import.meta.url), JSON.stringify(v2, null, 2) + '\n');
console.log('Updated versioned manifest schemas. Semantic rules and resource checks also run in CLI and Rust.');
