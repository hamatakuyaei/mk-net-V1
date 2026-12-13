import {mkdir,copyFile} from 'node:fs/promises';
import {createRequire} from 'node:module';
import {dirname,join} from 'node:path';
const require=createRequire(import.meta.url),root=dirname(require.resolve('swagger-ui-dist/package.json'));
await mkdir('web/public/vendor/swagger',{recursive:true});
for(const name of ['swagger-ui-bundle.js','swagger-ui.css','LICENSE'])await copyFile(join(root,name),join('web/public/vendor/swagger',name));
