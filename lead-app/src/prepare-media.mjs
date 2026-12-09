// Пакеты закреплены lock-файлом; устанавливаем права только двух бинарников.
import {chmodSync} from 'node:fs';
import {execFileSync} from 'node:child_process';
import {createRequire} from 'node:module';
import {dirname,join} from 'node:path';
const require=createRequire(import.meta.url);
if(process.platform!=='linux'||process.arch!=='x64')throw Error('Сборка рассчитана на Linux x64');
for(const name of ['ffmpeg','ffprobe']){
 const file=join(dirname(require.resolve(`@${name}-installer/linux-x64/package.json`)),name);
 chmodSync(file,0o755);
 execFileSync(file,['-version'],{stdio:'ignore'});
 console.log(name+': готов');
}
