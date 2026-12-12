const fs = require('fs');
const path = require('path');
const { execFileSync } = require('node:child_process');

const root = process.cwd();
const read = file => fs.readFileSync(path.join(root, file), 'utf8');
const assert = (condition, message) => {
  if (!condition) {
    console.error('FAIL ' + message);
    process.exitCode = 1;
  } else {
    console.log('PASS ' + message);
  }
};

const providersRoute = read('src/app/api/providers/route.ts');
assert((providersRoute.match(/const unauthorized = await requireAuth/g) || []).length >= 3, 'providers write routes require auth first');
assert(providersRoute.includes('isUuid'), 'providers route validates caller supplied provider id');

const activateProviderRoute = read('src/app/api/providers/activate/route.ts');
assert(activateProviderRoute.includes('const unauthorized = await requireAuth(request);'), 'provider activation route requires auth before writing settings');

const rollbackCase = 'preset recovery rolls back';
const report = execFileSync(process.execPath, [
  '--test', '--test-reporter=tap', '--test-name-pattern', rollbackCase, 'tests/audit-security-regression.test.cjs',
], { encoding: 'utf8' });
assert(report.split('\n').some(line => line.startsWith('ok ') && line.includes(rollbackCase) && !line.includes('# SKIP')),
  'import rolls back presets and entries when the character write fails');

const messageRoute = read('src/app/api/messages/[id]/route.ts');
assert(messageRoute.includes('function mergeMessageMetadata'), 'messages PUT uses metadata merge helper');
assert(/(?:const|let)\s+mergedMeta\s*=\s*mergeMessageMetadata/.test(messageRoute), 'messages PUT merges metadata instead of replacing it');
assert(!messageRoute.includes('run(JSON.stringify(body.metadata), id)'), 'messages PUT does not overwrite metadata with raw request body');

if (process.exitCode) process.exit(process.exitCode);
console.log('security consistency regression checks passed');
