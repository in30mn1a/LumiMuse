const fs = require('node:fs');

const DEFAULT_RM_OPTIONS = Object.freeze({
  recursive: true,
  force: true,
  maxRetries: 5,
  retryDelay: 100,
});

function removeTempDir(targetPath, options) {
  fs.rmSync(targetPath, {
    ...DEFAULT_RM_OPTIONS,
    ...options,
  });
}

module.exports = {
  DEFAULT_RM_OPTIONS,
  removeTempDir,
};
