import { awCandidate, AW_DAY_MS } from '../audio-wait/index.mjs';
import { verifiedCallTiming } from '../collect/call-timing.mjs';
import { isRecordingPlaceholder } from './recording-placeholder.mjs';

// У старых звонков MANGO вместо записи иногда так и остаётся служебный MP3.
// Проверяем только файл, который распознавание действительно выбрало бы по ID.
// Само событие звонка остаётся, содержание такого разговора неизвестно.
function historicalRecording(call, loseMs) {
  const end=Date.parse(verifiedCallTiming(call)?.end ?? call.END_TIME);
  return call.PROVIDER_ID==='VOXIMPLANT_CALL' && call.COMPLETED==='Y' && end < loseMs-AW_DAY_MS;
}

// В FILES у CRM-дела обычно есть ID и ссылка, но нет имени. Для свежих
// звонков имя берём с Диска до решения о готовности записи. Старые звонки
// не ставим в очередь ожидания и не меняем способ распознавания других файлов.
export async function readRecentRecordingNames(calls, {resolveFile,loseDate,nowMs}) {
  if (typeof resolveFile !== 'function') return calls;
  const cache=new Map(),output=[],loseMs=Date.parse(loseDate);
  for(const call of calls){
    const recent=awCandidate(call,loseMs,nowMs);
    if(!recent && !historicalRecording(call,loseMs)){output.push(call);continue;}
    const files=Array.isArray(call.FILES)?[]:{};
    for(const [key,file] of Object.entries(call.FILES||{})){
      const id=file?.id??file?.ID;
      if(!/^[1-9]\d*$/.test(String(id??'')) || ((file.name || file.NAME) && !isRecordingPlaceholder(file))){files[key]=file;continue;}
      if(!recent){
        const url=file.urlDownload || file.URL_DOWNLOAD || file.url || '';
        const selected=String(url).match(/(?:[?&]|^)fileId=(\d+)(?:[&#]|$)/)?.[1];
        if(selected!==String(id)){files[key]=file;continue;}
      }
      if(!cache.has(String(id))){
        try {
          const response=await resolveFile(Number(id)),data=response?.result;
          if(String(data?.ID)!==String(id)||typeof data.NAME!=='string'||!data.NAME)throw Error('Не получено имя записи с Диска');
          cache.set(String(id),data.NAME);
        } catch(error) {
          // Для старой записи без подтверждения сохраняем исходный путь
          // загрузки и строгую проверку результата STT. Не объявляем файл пустым.
          if(recent)throw error;
          files[key]=file;continue;
        }
      }
      files[key]={...file,name:cache.get(String(id))};
    }
    output.push({...call,FILES:files});
  }
  return output;
}
