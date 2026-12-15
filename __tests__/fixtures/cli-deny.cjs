const deny = () => {
  process.stderr.write('Unexpected network or process launch\n');
  throw Error('Blocked');
};
global.fetch = deny;
for (const module of ['node:http', 'node:https']) {
  require(module).get = require(module).request = deny;
}
for (const name of ['spawn', 'spawnSync', 'execFile', 'execFileSync']) require('node:child_process')[name] = deny;
require('node:module').syncBuiltinESMExports();
