'use strict';
const fs = require('node:fs');
const path = require('node:path');
const root = path.resolve(__dirname, '..');
const cli = path.join(root, 'packages', 'cli');
const source = path.join(root, 'dist', 'standalone.js');
if (!fs.existsSync(source)) {
  process.stderr.write('Standalone bundle missing. Run npm run compile before packaging.\n');
  process.exit(1);
}
fs.mkdirSync(path.join(cli, 'dist'), { recursive: true });
fs.copyFileSync(source, path.join(cli, 'dist', 'standalone.js'));
// The package ships the repository's license, and carries the version of the release it is built
// from: `codico --version` reports the version in the package's own package.json.
fs.copyFileSync(path.join(root, 'LICENSE'), path.join(cli, 'LICENSE'));
const manifestPath = path.join(cli, 'package.json');
const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
const { version } = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));
if (manifest.version !== version) {
  manifest.version = version;
  fs.writeFileSync(manifestPath, JSON.stringify(manifest, null, 2) + '\n');
  process.stdout.write(`Set the CLI package version to ${version}.\n`);
}
process.stdout.write('Prepared standalone CLI package.\n');
