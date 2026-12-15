const deny = () => {
  process.stderr.write('Unexpected network or process launch\n');
  throw Error('Blocked');
};
global.fetch = deny;
for (const module of ['node:http', 'node:https']) {
  require(module).get = require(module).request = deny;
}
require('node:child_process').spawn = deny;
require('node:module').syncBuiltinESMExports();

