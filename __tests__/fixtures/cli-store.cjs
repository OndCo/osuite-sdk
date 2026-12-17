// Replace OS credential helpers in the test child. The parent holds a
// volatile keyring over IPC. No credential is written to a fixture or the env.
const cp = require('node:child_process');
const { Writable } = require('node:stream');
const original = cp.execFile;
if (process.env.OSUITE_FIXTURE_TTY) {
  for (const stream of [process.stdin, process.stdout, process.stderr]) Object.defineProperty(stream, 'isTTY', { value: true });
  const spawn = cp.spawn;
  cp.spawn = (bin, args, options) => {
    if (!['open', 'xdg-open', 'rundll32'].includes(bin)) return spawn(bin, args, options);
    process.send({ op: 'browser', data: args.at(-1) });
    return { on() {}, unref() {} };
  };
}
cp.execFile = (bin, args, options, done) => {
  if (!/security$|secret-tool$|powershell\.exe$/i.test(bin)) return original(bin, args, options, done);
  let input = '';
  const stdin = new Writable({
    write(chunk, _encoding, cb) { input += chunk; cb(); },
    final(cb) {
      if (args.some(a => a.length > 256 || a.includes('osuite_cli_'))) throw Error('Unsafe helper arguments');
      const interactive = args[0] === '-i';
      const cmd = interactive ? input.trim().split(' ') : args;
      const op = { 'add-generic-password': 'write', 'find-generic-password': 'read', 'delete-generic-password': 'delete',
        lookup: 'read', store: 'write', clear: 'delete' }[cmd[0]] || cmd.at(-2);
      const key = bin.endsWith('security') ? cmd[cmd.indexOf('-a') + 1] : cmd.at(-1);
      const data = interactive ? cmd.at(-1) : input;
      if (data && (process.argv.some(a => a.includes(data)) || Object.values(process.env).some(a => a.includes(data)))) {
        throw Error('Leaked helper input');
      }
      process.once('message', reply => done(reply.error ? Error('Store locked') : null, reply.value || ''));
      process.send({ op, key, data });
      cb();
    },
  });
  return { stdin };
};
require('node:module').syncBuiltinESMExports();
