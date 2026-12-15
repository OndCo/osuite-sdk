import { paths, children } from './registry.mjs';
import { topics } from './parser.mjs';

function choices(path) {
  const entry = paths.get(path);
  const commands = children(path).map(name => name.split(' ').at(-1));
  if (path === 'help') commands.push(...children(), ...Object.keys(topics));
  const options = (entry || paths.get('help')).flags.flatMap(f => ['--' + f.name, ...(f.short ? ['-' + f.short] : [])]);
  return [...new Set([...commands, ...options])].join(' ');
}

export function completion(shell) {
  const rows = ['', ...paths.keys()].filter(name => !name.startsWith('-')).map(name => [name, choices(name)]);
  if (shell === 'powershell') return `Register-ArgumentCompleter -Native -CommandName osuite -ScriptBlock {
  param($wordToComplete, $commandAst, $cursorPosition)
  $tokens = $commandAst.CommandElements | Select-Object -Skip 1
  $path = @($tokens | Where-Object { $_.Extent.EndOffset -lt ($cursorPosition - $wordToComplete.Length) } | ForEach-Object { $_.Extent.Text }) -join ' '
  $items = switch ($path) {
${rows.map(([p, list]) => `    '${p}' { '${list}' }`).join('\n')}
  }
  $items -split ' ' | Where-Object { $_ -like "$wordToComplete*" }
}`;
  if (shell === 'fish') return `function __osuite_context
  set -l words (commandline -opc)
  test (string join ' ' -- $words) = "$argv[1]"
end
${rows.map(([p, list]) => `complete -c osuite -f -n '__osuite_context "osuite${p ? ' ' + p : ''}"' -a '${list}'`).join('\n')}`;
  const zsh = shell === 'zsh';
  return `${zsh ? '#compdef osuite\n' : ''}_osuite() {
  local context candidates
  ${zsh ? 'context="${(j: :)words[2,CURRENT-1]}"' : 'context="${COMP_WORDS[*]:1:COMP_CWORD-1}"'}
  case "$context" in
${rows.map(([p, list]) => `    '${p}') candidates='${list}' ;;`).join('\n')}
  esac
  ${zsh ? 'compadd -- ${=candidates}' : 'COMPREPLY=( $(compgen -W "$candidates" -- "${COMP_WORDS[COMP_CWORD]}") )'}
}
${zsh ? 'compdef _osuite osuite' : 'complete -F _osuite osuite'}`;
}

