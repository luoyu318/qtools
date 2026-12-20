import fs from 'node:fs/promises';
import { V1_PERMISSIONS, V2_PERMISSIONS } from './lib.mjs';

const patternRule = {
  type: 'string', minLength: 1, maxLength: 256,
  pattern: '^(?![\\s\\S]*\\(\\?)(?![\\s\\S]*\\\\[0-9k])[\\s\\S]+$',
  description: 'At most 256 UTF-8 bytes, with no special groups, look-around or backreferences. JSON Schema counts Unicode characters, not bytes. The CLI preflights a JavaScript Unicode RegExp-compatible subset, also accepting Rust \\A, \\z and \\x{...} escapes; the Rust host remains authoritative for regex syntax and compilation limits.',
};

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
v2.properties.window = {
  type: 'object', additionalProperties: false,
  description: 'Independent UI window configuration, available in Qtools 0.4.2. Omitted configuration keeps the host title bar. Cross-field size bounds are also checked by the CLI and host.',
  properties: {
    frame: { enum: ['host', 'custom'], default: 'host' },
    ...Object.fromEntries(['width', 'height', 'minWidth', 'minHeight', 'maxWidth', 'maxHeight'].map(name => [name, { type: 'number', minimum: 64, maximum: 8192 }])),
    resizable: { type: 'boolean', default: true }, maximizable: { type: 'boolean', default: true },
    transparent: { type: 'boolean' },
    shadow: { type: 'boolean', description: 'Native window shadow. Defaults to true for host framing and false for custom framing; an explicit value takes precedence.' },
    position: { enum: ['center', 'remember'], default: 'center' },
  },
  allOf: [{
    if: { not: { required: ['frame'], properties: { frame: { const: 'custom' } } } },
    then: { properties: { minWidth: { minimum: 520 }, minHeight: { minimum: 380 }, width: { minimum: 520 }, height: { minimum: 380 } } },
  }],
};
delete v2.allOf;
v2.$defs.permission.properties.id.enum = [...V2_PERMISSIONS];
v2.$defs.acceptedContext.properties.image = { type: 'boolean' };
v2.$defs.acceptedContext.properties.fileExtensions.maxItems = 24;
v2.$defs.acceptedContext.properties.fileExtensions.items.pattern = '^\\*$|^\\.[a-zA-Z0-9][a-zA-Z0-9._+-]*$';
Object.assign(v2.$defs.acceptedContext.properties, {
  directory: { type: 'boolean' },
  multiple: { type: 'boolean' },
  maxItems: { type: 'integer', minimum: 1, maximum: 64 },
  patterns: { type: 'array', minItems: 1, maxItems: 8, uniqueItems: true, items: structuredClone(patternRule) },
});
v2.$defs.acceptedContext.allOf = [{
  if: { required: ['maxItems'], properties: { maxItems: { minimum: 2 } } },
  then: { required: ['multiple'], properties: { multiple: { const: true } } },
}];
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
const openMode = { enum: ['embedded','detached'] };
v3.$defs.command.properties.openMode = openMode;
v3.$defs.command.properties.internal = {type: "boolean", default: false, description: "Plugin-owned auxiliary detached view; excluded from launcher. Requires updated host."};
Object.assign(v3.properties.window.properties, {
  openMode, closeBehavior: {enum:['close','hideToTray']}, opacity:{type:'number',minimum:0,maximum:1},
  backdrop:{enum:['none','blur','acrylic','mica']},
  shape:{ type:'object', required:['type'], properties:{
    type:{enum:['rect','roundedRect','ellipse','polygon']}, unit:{enum:['px','ratio']},
    radius:{type:'number',minimum:0}, points:{ type:'array',minItems:3,maxItems:512,
      items:{type:'object',required:['x','y'],properties:{x:{type:'number',minimum:0},y:{type:'number',minimum:0}}} }
  } }
});
const action = {type:'object',required:['type'],properties:{ type:{enum:['show','command','event']},id:{type:'string'},commandId:{type:'string'} }};
v3.properties.tray = { type:'object',additionalProperties:false,properties:{
  icon:{$ref:'#/$defs/packagePath'}, tooltip:{type:'string',maxLength:128}, click:action, doubleClick:action,
  menu:{type:'array',maxItems:64,items:{oneOf:[{type:'object',required:['type'],properties:{type:{const:'separator'}}},
    {...action,required:['type','id','label'],properties:{...action.properties,label:{type:'string'},enabled:{type:'boolean'},checked:{type:'boolean'}}}]}}
}};
const menuTypes = v3.properties.tray.properties.menu.items.oneOf;
menuTypes.push({type:'object',required:['type','id','label','items'],properties:{
  type:{const:'submenu'},id:{type:'string'},label:{type:'string'},enabled:{type:'boolean'},
  items:{type:'array',minItems:1,maxItems:63,items:{oneOf:menuTypes.slice()}}
}});
v3.properties.resources = { type: 'array', maxItems: 64, uniqueItems: true, items: { $ref: '#/$defs/packagePath' } };
v3.properties.contributes.properties.commands.minItems = 0;
v3.properties.contributes.properties.searchProviders = { type: 'array', maxItems: 8, items: { $ref: '#/$defs/searchProvider' } };
v3.$defs.command.properties.mode = { enum: ['view', 'action', 'background'], default: 'view' };
v3.$defs.searchProvider = {
  type: 'object', additionalProperties: false, required: ['id', 'title'],
  properties: {
    id: { type: 'string', minLength: 1, maxLength: 48, pattern: '^[a-z0-9]+(?:-[a-z0-9]+)*$' },
    title: { type: 'string', minLength: 1, maxLength: 64 },
    keywords: { type: 'array', maxItems: 8, uniqueItems: true, items: { type: 'string', minLength: 1, maxLength: 32, pattern: '^\\S+$' } },
    patterns: { type: 'array', maxItems: 8, uniqueItems: true, items: structuredClone(patternRule) },
  },
  anyOf: [{ required: ['keywords'], properties: { keywords: { minItems: 1 } } }, { required: ['patterns'], properties: { patterns: { minItems: 1 } } }],
};
v3.$defs.packagePath.pattern = '^(?!/)(?!.*(?:^|/)(?:\\.\\.?|(?:CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])(?:\\.[^/]*)?)(?:/|$))(?!.*[. ](?:/|$))(?!.*//)[A-Za-z0-9.@+~!$&\'(),;=\\[\\]{}% /-]+$';
v3.allOf = [
  { if: { properties: { contributes: { properties: { commands: { contains: { required: ['mode'], properties: { mode: { enum: ['action', 'background'] } } } } } } } }, then: { required: ['backend'] } },
  { anyOf: [{ required: ['entry'], properties: { entry: { type: 'string', minLength: 1 } } }, { required: ['backend'] }] },
  { if: { required: ['lifecycle'], properties: { lifecycle: { const: 'persistent' } } }, then: { required: ['backend'] } },
  { if: { required: ['contributes'], properties: { contributes: { required: ['searchProviders'], properties: { searchProviders: { minItems: 1 } } } } }, then: { required: ['backend', 'lifecycle'], properties: { lifecycle: { const: 'persistent' } } } },
  { if: { required: ['window'] }, then: { required: ['entry'], properties: { entry: { type: 'string', minLength: 1 } } } },
];
await fs.writeFile(new URL('../../docs/schemas/qtools-plugin-v3.schema.json', import.meta.url), JSON.stringify(v3, null, 2) + '\n');
console.log('Updated versioned manifest schemas. Semantic rules and resource checks also run in CLI and Rust.');
