import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { runInbox } from '../src/inbox.mjs';

export { runInbox };

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  try {
    const status = await runInbox(process.argv.slice(2));
    if (typeof status === 'string') console.log(status);
  } catch (error) {
    console.error(`Pitwall inbox: ${error.message}`);
    process.exitCode = 1;
  }
}
