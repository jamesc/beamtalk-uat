import { appendFileSync } from 'node:fs';

/**
 * One `name=value` line for `$GITHUB_OUTPUT` (BT-5427). The file is line-oriented, so a value with
 * a CR or LF would end the line and let the rest of it be read as further outputs. Several values
 * derive from data a PR author influences (an archive filename in the pr-gate flow), so the
 * writer refuses them rather than trusting every caller to have cleaned them.
 */
export function formatOutput(name: string, value: string): string {
  if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(name)) throw new Error(`refusing to write GITHUB_OUTPUT: bad output name ${JSON.stringify(name)}`);
  if (/[\r\n]/.test(value)) throw new Error(`refusing to write GITHUB_OUTPUT ${name}: the value contains a line break (${JSON.stringify(value.slice(0, 80))})`);
  return `${name}=${value}\n`;
}

/**
 * Append one output to `file` (default `$GITHUB_OUTPUT`) and echo the line to stdout. The echo comes
 * AFTER validation: the runner reads stdout for `::` workflow commands, so a raw value logged first
 * would be an injection of its own.
 */
export function writeOutput(name: string, value: string, file: string | undefined = process.env.GITHUB_OUTPUT): void {
  const line = formatOutput(name, value); // validate even with no file, so a local run fails like CI
  process.stdout.write(line);
  if (file) appendFileSync(file, line);
}
