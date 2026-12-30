import { validPassword } from '@mote/protocol';
import { CliError } from './errors.js';
import type { LoginInput } from './terminal.js';

export async function readPasswordLine(stream: AsyncIterable<Uint8Array>) {
  const bytes: Buffer[] = [];
  let length = 0;
  for await (const part of stream) {
    length += part.length;
    if (length > 258) throw new CliError('Expected a single password of at most 256 bytes');
    bytes.push(Buffer.from(part));
  }
  const value = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true })
    .decode(Buffer.concat(bytes))
    .replace(/\r?\n$/, '');
  if (!validPassword(value)) throw new CliError('Expected one non-empty password line');
  return value;
}

// Read in raw mode without echoing typed or pasted password bytes.
export function promptPassword(input: LoginInput, write: (prompt: string) => void) {
  if (!input.isTTY) throw new CliError('Use --password-stdin with redirected input');
  const raw = input.isRaw;
  const flowing = input.readableFlowing;
  return new Promise<string>((resolve, reject) => {
    const decoder = new TextDecoder();
    let line = '';
    let first: string | undefined;
    const stop = () => {
      input.removeListener('data', data);
      input.removeListener('end', cancel);
      input.removeListener('error', cancel);
      input.setRawMode(!!raw);
      if (!flowing) input.pause();
    };
    const cancel = () => {
      stop();
      reject(new CliError('Password entry cancelled or passwords did not match'));
    };
    const data = (part: string | Buffer) => {
      for (const char of typeof part === 'string' ? part : decoder.decode(part, { stream: true })) {
        if (char === '\r' || char === '\n') {
          if (!validPassword(line)) return cancel();
          if (first === undefined) {
            first = line;
            line = '';
            write('Confirm password:');
          } else if (first === line) {
            stop();
            resolve(line);
            return;
          } else return cancel();
        } else if (char === '\x7f' || char === '\b') line = [...line].slice(0, -1).join('');
        else if (char < ' ' || line.length >= 256) return cancel();
        else line += char;
      }
    };
    input.setRawMode(true);
    input.on('data', data);
    input.on('end', cancel);
    input.on('error', cancel);
    input.resume();
    write('Access password (hidden):');
  });
}
