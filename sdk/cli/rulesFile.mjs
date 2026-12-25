import fs from 'node:fs';
import { usage } from './errors.mjs';

const PATH = '/api/policies/rules-file';
const MAX_BYTES = 256 * 1024;

// Says what to do next about the file, not about the connection.
async function ask(client, ...request) {
  try { return await client._request(PATH, ...request); } catch (error) {
    const code = error.response?.code ?? error.code;
    if (error.status === 404) {
      throw Object.assign(new Error('This Studio does not know rules files yet.'), { code: 'STUDIO_TOO_OLD', hint: 'Update Studio, then run this command again.', next: ['osuite status'] });
    }
    if (code === 'RULES_FILES_WAITING') Object.assign(error, { hint: 'Open Rules in Studio, then Add from a policy.', next: ['osuite status'] });
    else if (/^RULES_FILE_/.test(code)) Object.assign(error, { hint: 'Nothing was sent. The prompt describes the format.', next: ['osuite policies prompt'] });
    throw error;
  }
}

/** Prints what a person or an agent gives to an AI together with a company policy. */
export async function rulesPrompt(args, client, io) {
  const { format, prompt, names } = await ask(client, 'GET', null, args['no-names'] ? { names: 'false' } : undefined);
  io.data({ format, prompt, names }, prompt);
}

function readAnswer(file) {
  let bytes;
  try { bytes = fs.readFileSync(file === '-' ? 0 : file); }
  catch (error) { throw usage(`The rules file cannot be read (${error.code}). Give its path, or - to read standard input.`); }
  if (bytes.length > MAX_BYTES) throw usage(`Use a rules file of at most ${MAX_BYTES / 1024} KB. Split the policy and send one part at a time.`);
  const text = bytes.toString('utf8');
  if (!text.trim()) throw usage('The rules file is empty.');
  return text;
}

const amount = (number, one, many) => `${number} ${number === 1 ? one : many}`;

/** Checks a rules file. Without --check, it then waits in Studio until a person adds its rules. */
export async function proposeRules(args, getClient, io) {
  const text = readAnswer(args._[0]);
  const client = getClient();
  const { review } = await ask(client, 'POST', { text });
  if (review.to_correct) {
    throw Object.assign(new Error(review.to_correct), { code: 'RULES_FILE_NEEDS_CORRECTION', exit: 1 });
  }
  const count = state => review.rules.filter(rule => rule.state === state).length;
  const result = {
    title: review.source.title || null, new_rules: count('new'), already_in_place: count('present') + count('repeated'), not_usable: count('unusable'),
    questions: review.questions, not_covered: review.not_covered,
  };
  const { proposal } = args.check || !result.new_rules ? {} : await ask(client, 'POST', { text, propose: true });
  const lines = [
    proposal ? 'Sent to Studio. No rule changes until an owner or admin adds it there.'
      : result.new_rules ? 'The file can be used. Nothing was sent.' : 'Nothing was sent. The file has no new rule for this workspace.',
    `  ${amount(result.new_rules, 'new rule', 'new rules')}, ${result.already_in_place} already in place, ${amount(review.not_covered.length, 'sentence', 'sentences')} that no rule covers`,
    // Whatever an AI could correct was reported above.
    ...(result.not_usable ? [`  ${amount(result.not_usable, 'rule', 'rules')} cannot be added while a rule test is running. Studio says for which agent.`] : []),
    ...(proposal ? [`  Review  ${proposal.review_url}`] : []),
    ...(review.questions.length ? ['Questions to settle', ...review.questions.map(question => `  - ${question}`)] : []),
  ];
  io.data({ status: proposal ? 'waiting_for_review' : 'checked', ...(proposal ? { id: proposal.id, review_url: proposal.review_url, expires_at: proposal.expires_at } : {}), ...result }, lines.join('\n'));
}
