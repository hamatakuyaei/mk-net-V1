import {readFileSync,writeFileSync} from 'node:fs';
import {randomBytes} from 'node:crypto';
import {spawn} from 'node:child_process';
import {parse} from 'dotenv';
let source=readFileSync('.env','utf8');let env=parse(source);
if(!env.ORIGIN_SECRET){const key=randomBytes(32).toString('base64url');source+='\nORIGIN_SECRET='+key+'\n';writeFileSync('.env',source,{mode:0o600});env=parse(source);}
const child=spawn(process.execPath,['node_modules/wrangler/bin/wrangler.js','secret','bulk'],{stdio:['pipe','inherit','inherit']});
child.stdin.end(JSON.stringify({ORIGIN_SECRET:env.ORIGIN_SECRET,ORIGIN_URL:'https://mk-net-origin.nittc.jp'}));
child.on('exit',code=>process.exit(code??1));
