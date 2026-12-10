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
v2.description = 'Legacy Qtools UI manifest. Permission declarations are informational in Qtools 0.4.0.';
v2.properties.manifestVersion.const = 2;
v2.properties.permissions.maxItems = 32;
v2.properties.data = {
  type: 'object', additionalProperties: false, required: ['version'],
  properties: {
    version: { type: 'integer', minimum: 1, maximum: 2147483647 },
    compatibleVersions: { type: 'array', maxItems: 32, uniqueItems: true, items: { type: 'integer', minimum: 1, maximum: 2147483647 } },
  },
};
delete v2.allOf;
v2.$defs.permission.properties.id.enum = [...V2_PERMISSIONS];
v2.$defs.acceptedContext.properties.image = { type: 'boolean' };
v2.$defs.acceptedContext.properties.fileExtensions.maxItems = 24;
await fs.writeFile(new URL('../../docs/schemas/qtools-plugin-v2.schema.json', import.meta.url), JSON.stringify(v2, null, 2) + '\n');
const v3 = structuredClone(v2);
v3.$id = 'urn:qtools:plugin:manifest:3';
v3.title = 'Qtools Plugin Manifest v3';
v3.description = 'Qtools 0.4.0 UI and Node backend manifest. Capabilities describe usage and never grant or deny calls.';
v3.properties.manifestVersion.const = 3;
v3.required = v3.required.filter(field => field !== 'entry');
v3.properties.entry = { anyOf: [{ const: '' }, { $ref: '#/$defs/packagePath' }] };
v3.properties.backend = { $ref: '#/$defs/packagePath', pattern: '\\.(?:mjs|cjs|js)$' };
v3.properties.lifecycle = { enum: ['on-demand', 'persistent'], default: 'on-demand' };
v3.properties.engines.properties.node = { type: 'string', minLength: 1, maxLength: 128 };
v3.properties.capabilities = { type: 'array', maxItems: 128, items: { type: 'object', additionalProperties: false, required: ['id', 'reason'], properties: { id: { type: 'string', pattern: '^[a-zA-Z][a-zA-Z0-9._-]{0,95}$' }, reason: { type: 'string', minLength: 1, maxLength: 200 } } } };
v3.properties.resources = { type: 'array', maxItems: 64, uniqueItems: true, items: { $ref: '#/$defs/packagePath' } };
v3.properties.contributes.properties.commands.minItems = 0;
v3.$defs.packagePath.pattern = '^(?!/)(?!.*(?:^|/)(?:\\.\\.?|(?:CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])(?:\\.[^/]*)?)(?:/|$))(?!.*[. ](?:/|$))(?!.*//)[A-Za-z0-9.@+~!$&\'(),;=\\[\\]{}% /-]+$';
v3.allOf = [
  { anyOf: [{ required: ['entry'], properties: { entry: { type: 'string', minLength: 1 } } }, { required: ['backend'] }] },
  { if: { required: ['lifecycle'], properties: { lifecycle: { const: 'persistent' } } }, then: { required: ['backend'] } },
];
await fs.writeFile(new URL('../../docs/schemas/qtools-plugin-v3.schema.json', import.meta.url), JSON.stringify(v3, null, 2) + '\n');
console.log('Updated versioned manifest schemas. Semantic rules and resource checks also run in CLI and Rust.');
