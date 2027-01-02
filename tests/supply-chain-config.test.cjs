const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');

const root = path.resolve(__dirname, '..');

function extractWorkflowJob(source, jobName) {
  const marker = `  ${jobName}:`;
  const start = source.indexOf(marker);
  if (start === -1) return '';
  const remainder = source.slice(start + marker.length);
  const nextJob = remainder.search(/^  [a-zA-Z0-9_-]+:\s*$/m);
  return nextJob === -1 ? source.slice(start) : source.slice(start, start + marker.length + nextJob);
}

test('CI pins action references and the Ubuntu runner to immutable versions', () => {
  const ci = fs.readFileSync(path.join(root, '.github', 'workflows', 'ci.yml'), 'utf8');
  const actionReferences = [...ci.matchAll(/^\s*uses:\s*([^\s@]+)@([^\s#]+).*$/gm)];

  assert.ok(actionReferences.length >= 2, 'expected the CI workflow to use pinned actions');
  for (const [, action, reference] of actionReferences) {
    assert.match(reference, /^[0-9a-f]{40}$/, `${action} must use a full commit SHA`);
  }

  assert.doesNotMatch(ci, /runs-on:\s*ubuntu-latest\b/);
  assert.match(ci, /runs-on:\s*ubuntu-(?:22\.04|24\.04)\b/);
  assert.doesNotMatch(ci, /runs-on:\s*windows-latest\b/);
  assert.match(ci, /runs-on:\s*windows-2022\b/);
});

test('CI includes a Windows gate that does not block docker-smoke', () => {
  const ci = fs.readFileSync(path.join(root, '.github', 'workflows', 'ci.yml'), 'utf8');
  const windowsJob = extractWorkflowJob(ci, 'verify-windows');
  const dockerJob = extractWorkflowJob(ci, 'docker-smoke');
  const ubuntuJob = extractWorkflowJob(ci, 'verify');

  assert.notEqual(windowsJob, '', 'expected a separate verify-windows job');
  assert.match(windowsJob, /runs-on:\s*windows-2022\b/);
  assert.match(windowsJob, /node-version:\s*['"]?24['"]?\b/);
  assert.match(windowsJob, /npm ci\b/);
  assert.match(windowsJob, /npm run lint\b/);
  assert.match(windowsJob, /npm test\b/);
  assert.match(windowsJob, /npm run build\b/);
  assert.doesNotMatch(windowsJob, /needs:\s*/);

  // Ubuntu verify and Windows both run on the Node 24 LTS baseline.
  assert.match(ubuntuJob, /node-version:\s*\[24\]/);

  // docker-smoke stays gated only on the Ubuntu verify matrix.
  assert.match(dockerJob, /needs:\s*verify\b/);
  assert.doesNotMatch(dockerJob, /needs:\s*\[[^\]]*verify-windows/);
  assert.doesNotMatch(dockerJob, /needs:\s*verify-windows\b/);
});

test('Docker stages pin node:24-slim to one multi-architecture manifest digest', () => {
  const dockerfile = fs.readFileSync(path.join(root, 'Dockerfile'), 'utf8');
  const fromReferences = [...dockerfile.matchAll(/^FROM\s+node:24-slim@sha256:([0-9a-f]{64})\s+AS\s+\w+\s*$/gm)];

  assert.equal(fromReferences.length, 3, 'all three Node stages must pin a digest');
  assert.equal(new Set(fromReferences.map((match) => match[1])).size, 1);
});

test('Dependabot maintains GitHub Actions, Docker, and npm pinned references', () => {
  const dependabot = fs.readFileSync(path.join(root, '.github', 'dependabot.yml'), 'utf8');

  assert.match(dependabot, /package-ecosystem:\s*["']github-actions["']/);
  assert.match(dependabot, /package-ecosystem:\s*["']docker["']/);
  assert.match(dependabot, /package-ecosystem:\s*["']npm["']/);
  assert.match(dependabot, /directory:\s*["']\/["']/);
  assert.match(dependabot, /interval:\s*["']weekly["']/);
  // 分组 + major ignore：避免每个包单独开 PR，并挡住危险 major 自动升级。
  assert.match(dependabot, /groups:/);
  assert.match(dependabot, /production-deps:/);
  assert.match(dependabot, /development-deps:/);
  assert.match(dependabot, /dependency-name:\s*["']typescript["']/);
  assert.match(dependabot, /dependency-name:\s*["']undici["']/);
  assert.match(dependabot, /dependency-name:\s*["']node["']/);
  assert.match(dependabot, /dependency-name:\s*["']react-markdown["']/);
  assert.match(dependabot, /dependency-name:\s*["']eslint["']/);
  assert.match(dependabot, /dependency-name:\s*["']@types\/node["']/);
  assert.match(dependabot, /update-types:\s*\[["']version-update:semver-major["']\]/);
});

test('CI has an isolated Docker delivery smoke with readiness and unconditional cleanup', () => {
  const ci = fs.readFileSync(path.join(root, '.github', 'workflows', 'ci.yml'), 'utf8');
  const job = extractWorkflowJob(ci, 'docker-smoke');

  assert.notEqual(job, '', 'expected a separate docker-smoke job');
  assert.match(job, /needs:\s*verify/);
  assert.match(job, /runs-on:\s*ubuntu-24\.04\b/);
  assert.match(job, /docker build\b/);
  assert.match(job, /--build-arg\s+LUMIMUSE_BUILD_SHA="?\$\{?GITHUB_SHA\}?"?/);
  assert.match(job, /docker run\b/);
  assert.match(job, /ACCESS_PASSWORD/);
  assert.match(job, /AUTH_SECRET/);
  assert.match(job, /\/api\/health\?ready=1/);
  assert.match(job, /parsed\.build\s*!==\s*process\.env\.GITHUB_SHA/);
  assert.match(job, /process\.getuid\(\)/);
  assert.match(job, /process\.getuid\(\) !== 1001/);
  assert.doesNotMatch(job, /--user\b/, 'smoke must verify the image default USER rather than overriding it');
  assert.match(job, /docker logs/);
  assert.match(job, /if:\s*failure\(\)/);
  assert.match(job, /if:\s*always\(\)/);
  assert.match(job, /docker rm\b/);
  assert.match(job, /docker volume rm\b/);

  const mountedVolumes = [...job.matchAll(/-v\s+"?\$[A-Z_]+:\/app\/(?:data|public\/(?:generated|avatars|attachments))"?/g)];
  assert.equal(mountedVolumes.length, 4, 'expected named volumes for all four persistent paths');
  assert.ok((job.match(/docker volume create/g) || []).length >= 4);
});

test('Docker and Compose propagate a build SHA into the runtime health metadata', () => {
  const dockerfile = fs.readFileSync(path.join(root, 'Dockerfile'), 'utf8');
  const compose = fs.readFileSync(path.join(root, 'docker-compose.yml'), 'utf8');

  assert.match(dockerfile, /ARG LUMIMUSE_BUILD_SHA=local/);
  assert.match(dockerfile, /ENV LUMIMUSE_BUILD_SHA=\$LUMIMUSE_BUILD_SHA/);
  assert.match(compose, /LUMIMUSE_BUILD_SHA:\s*\$\{LUMIMUSE_BUILD_SHA:-local\}/);
});

test('CI deduplicates push and pull_request runs by source commit and Docker uses plain npm ci', () => {
  const ci = fs.readFileSync(path.join(root, '.github', 'workflows', 'ci.yml'), 'utf8');
  const dockerfile = fs.readFileSync(path.join(root, 'Dockerfile'), 'utf8');

  assert.match(ci, /on:\s*\n\s+push:\s*\n\s+pull_request:/);
  assert.match(ci, /group:\s*ci-\$\{\{\s*github\.workflow\s*\}\}-\$\{\{\s*github\.event\.pull_request\.head\.sha\s*\|\|\s*github\.sha\s*\}\}/);
  assert.doesNotMatch(ci, /group:[^\n]*github\.ref/, 'push and pull_request refs differ for the same source commit');
  assert.match(ci, /cancel-in-progress:\s*true/);
  assert.match(dockerfile, /RUN npm ci\s*$/m);
  assert.doesNotMatch(dockerfile, /npm ci[^\n]*--frozen-lockfile/);
});

test('Compose bounds container log growth with local rotation settings', () => {
  const compose = fs.readFileSync(path.join(root, 'docker-compose.yml'), 'utf8');

  assert.match(compose, /logging:\s*\n\s+driver:\s*["']?json-file["']?/);
  assert.match(compose, /max-size:\s*["']10m["']/);
  assert.match(compose, /max-file:\s*["']3["']/);
});

test('CI uses read-only permissions, disables persisted checkout credentials, and reports production dependency audits without blocking', () => {
  const ci = fs.readFileSync(path.join(root, '.github', 'workflows', 'ci.yml'), 'utf8');
  const topLevel = ci.slice(0, ci.indexOf('\njobs:'));

  assert.match(topLevel, /^permissions:\s*\n\s+contents:\s*read\s*$/m);

  for (const jobName of ['verify', 'verify-windows', 'docker-smoke']) {
    const job = extractWorkflowJob(ci, jobName);
    assert.notEqual(job, '', `expected ${jobName} job in ci.yml`);
    assert.match(
      job,
      /uses:\s*actions\/checkout@[0-9a-f]{40}[^\n]*\n\s+with:\s*\n\s+persist-credentials:\s*false\b/,
      `${jobName} checkout must set persist-credentials: false`,
    );
  }

  const verifyJob = extractWorkflowJob(ci, 'verify');
  assert.match(verifyJob, /run:\s*npm audit --omit=dev --audit-level=high \|\| echo "::warning /);
});

test('Deploy always ships the newest green commit and ignores failed CI runs in its queue', () => {
  const deploy = fs.readFileSync(path.join(root, '.github', 'workflows', 'deploy.yml'), 'utf8').replace(/\r\n/g, '\n');
  const buildJob = extractWorkflowJob(deploy, 'build-and-push');
  const deployJob = extractWorkflowJob(deploy, 'deploy');

  // 触发者的 SHA 只能作为候选之一，不能直接用于检出、构建或部署
  const triggerShaLines = deploy.split('\n').filter(line => line.includes('workflow_run.head_sha'));
  assert.deepEqual(triggerShaLines.map(line => line.trim()), ['TRIGGER_SHA: ${{ github.event.workflow_run.head_sha }}']);
  assert.match(buildJob, /runs\?branch=master&event=push&status=success/);
  assert.match(buildJob, /max_by\(\.run\)\.sha/);
  assert.match(buildJob, /ref: \$\{\{ steps\.target\.outputs\.sha \}\}/);
  assert.match(buildJob, /\n {10}SHA: \$\{\{ steps\.target\.outputs\.sha \}\}/);
  assert.match(deployJob, /\n {6}SHA: \$\{\{ needs\.build-and-push\.outputs\.sha \}\}/);

  // 已发布的镜像不重新构建；未通过 CI 的触发不占用部署队列
  assert.ok(buildJob.indexOf('docker manifest inspect') < buildJob.indexOf('docker build '));
  assert.match(deploy, /group: \$\{\{ github\.event\.workflow_run\.conclusion == 'success' && github\.event\.workflow_run\.event == 'push' && 'deploy-lumimuse' \|\| format\('deploy-skipped-\{0\}', github\.run_id\) \}\}/);
});

test('Deploy splits build-and-push from production-gated server deploy with least-privilege permissions', () => {
  const deploy = fs.readFileSync(path.join(root, '.github', 'workflows', 'deploy.yml'), 'utf8');
  const topLevel = deploy.slice(0, deploy.indexOf('\njobs:'));
  const buildJob = extractWorkflowJob(deploy, 'build-and-push');
  const deployJob = extractWorkflowJob(deploy, 'deploy');

  assert.match(topLevel, /^permissions:\s*\{\}\s*$/m);
  assert.match(topLevel, /cancel-in-progress:\s*false\b/);

  const actionReferences = [...deploy.matchAll(/^\s*uses:\s*([^\s@]+)@([^\s#]+).*$/gm)];
  assert.ok(actionReferences.length >= 1, 'expected deploy workflow to use pinned actions');
  for (const [, action, reference] of actionReferences) {
    assert.match(reference, /^[0-9a-f]{40}$/, `${action} must use a full commit SHA`);
  }

  assert.notEqual(buildJob, '', 'expected a build-and-push job in deploy.yml');
  assert.match(buildJob, /if:\s*github\.event\.workflow_run\.conclusion == 'success' && github\.event\.workflow_run\.event == 'push'/);
  assert.match(buildJob, /permissions:\s*\n\s+contents:\s*read\s*\n\s+packages:\s*write\s*\n\s+actions:\s*read\b/);
  assert.match(buildJob, /persist-credentials:\s*false\b/);
  assert.match(buildJob, /docker push\b/);

  assert.notEqual(deployJob, '', 'expected a deploy job in deploy.yml');
  assert.match(deployJob, /needs:\s*build-and-push\b/);
  assert.match(deployJob, /environment:\s*production\b/);
  assert.match(deployJob, /permissions:\s*\n\s+packages:\s*read\b/);
  assert.doesNotMatch(deployJob, /packages:\s*write\b/);
  assert.doesNotMatch(deployJob, /actions\/checkout/);
  assert.match(deployJob, /if:\s*always\(\)/);
  assert.match(deployJob, /rm -f ~\/\.ssh\/deploy_key/);
});
