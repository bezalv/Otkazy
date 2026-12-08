import { awCandidate } from '../audio-wait/index.mjs';
import { isRecordingPlaceholder } from './recording-placeholder.mjs';

// В FILES у CRM-дела обычно есть ID и ссылка, но нет имени. Для свежих
// звонков имя берём с Диска до решения о готовности записи.
export async function readRecentRecordingNames(calls, {resolveFile,loseDate,nowMs}) {
  if (typeof resolveFile !== 'function') return calls;
  const cache=new Map(),output=[];
  for(const call of calls){
    if(!awCandidate(call,Date.parse(loseDate),nowMs)){output.push(call);continue;}
    const files=Array.isArray(call.FILES)?[]:{};
    for(const [key,file] of Object.entries(call.FILES||{})){
      const id=file?.id??file?.ID;
      if(!/^[1-9]\d*$/.test(String(id??'')) || ((file.name || file.NAME) && !isRecordingPlaceholder(file))){files[key]=file;continue;}
      if(!cache.has(String(id))){
        const response=await resolveFile(Number(id)),data=response?.result;
        if(String(data?.ID)!==String(id)||typeof data.NAME!=='string'||!data.NAME)throw Error('Не получено имя записи с Диска');
        cache.set(String(id),data.NAME);
      }
      files[key]={...file,name:cache.get(String(id))};
    }
    output.push({...call,FILES:files});
  }
  return output;
}
