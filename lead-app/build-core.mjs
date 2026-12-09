// Изолированный снимок проверенного движка. Рабочее приложение сделок не меняется.
import {execFileSync} from 'node:child_process';
import {mkdir,writeFile,readFile} from 'node:fs/promises';
import {dirname,resolve} from 'node:path';
import {createHash} from 'node:crypto';
const revision='567d3d2';
const root=resolve(import.meta.dirname,'..');
const files=new Map();
async function include(path){
 if(files.has(path))return;
 const text=execFileSync('git',['show',`${revision}:${path}`],{cwd:root,encoding:'utf8',maxBuffer:8e6});
 files.set(path,text);
 for(const m of text.matchAll(/(?:from\s*|import\s*\()(['"])(\.[^'"\n]+)\1/g)){
  const full=resolve(root,dirname(path),m[2]);
  const relative=full.slice(root.length+1).replaceAll('\\','/');
  if(!relative.startsWith('app/src/'))throw Error('External source dependency: '+relative);
  await include(relative);
 }
}
for(const entry of ['process-deal.mjs','bitrix-client.mjs','bitrix-limiter.mjs','stt/child.mjs','stt/server.cjs','stt/install-preferred-linux.mjs','stt-client.mjs','polza-client.mjs','media/download.mjs'])await include('app/src/'+entry);
const manifest={revision,entity:'lead',files:[]};
for(const [path,original] of files){
 let source=original.replaceAll('C23:LOSE','JUNK').replaceAll('C23:UC_F0XO84','4')
  .replaceAll('crm.deal.','crm.lead.').replaceAll("'deal'","'lead'").replaceAll('"deal"','"lead"')
  .replaceAll("'DEAL'","'LEAD'").replaceAll('"DEAL"','"LEAD"')
  .replaceAll('entityTypeId: 2','entityTypeId: 1').replaceAll('body.entityTypeId === 2','body.entityTypeId === 1')
  .replaceAll('OWNER_TYPE_ID: 2','OWNER_TYPE_ID: 1').replaceAll('UF_CRM_1584703948317','UF_CRM_1743476995176')
  .replaceAll('`D_${id}`','`L_${id}`').replaceAll('v3.1-20261209','leads-v1-20261209')
  .replaceAll('/^C\\d+:LOSE$/','/^JUNK$/');
 if(path.endsWith('/collect/index.mjs')){
  source=source.replace(/const SKIP_REASONS = \{[\s\S]*?\};/,'const SKIP_REASONS = {}; // В лидах все причины проверяются по содержанию.');
  source=source.replace(/    if \(String\(deal.ASSIGNED_BY_ID\) === '20903'\) \{[\s\S]*?\n    \}/,'');
  const begin=source.indexOf('    if (deal.LEAD_ID &&');
  const end=source.indexOf('    sources.calls.timing_verified',begin);
  if(begin<0||end<0)throw Error('Origin-lead anchor missing');
  source=source.slice(0,begin)+source.slice(end);
  source=source.replace("'deal_owner_and_bound_origin_lead'","'lead_owner'");
  source=source.replace('lead_id: deal.LEAD_ID ? Number(deal.LEAD_ID) : null','lead_id: Number(deal.ID)');
  source=source.replace('result.raw = raw;','result.raw = raw; raw.lead = deal;');
  source=source.replace("  await source('openlines',",`  if (String(deal.COMMENTS || '').trim()) {
    const modified = Date.parse(deal.DATE_MODIFY), cutoff = Date.parse(dealData.lose_date);
    const generated = /^\\s*BitrixGPT\\b/i.test(String(deal.COMMENTS).replace(/\\[\\/?[^\\]]+\\]/g, '').replace(/<[^>]+>/g, '').trim());
    sources.comments.card_comment_scope = generated ? 'ai_summary_excluded' : Number.isFinite(modified) && modified < cutoff ? 'included' : 'after_cutoff_or_undated';
    if (sources.comments.card_comment_scope === 'included') raw.comments.push({
      ID:'lead_field_' + id, CREATED:deal.DATE_MODIFY, AUTHOR_ID:deal.MODIFY_BY_ID || deal.ASSIGNED_BY_ID,
      COMMENT:'Поле «Комментарий» карточки лида: ' + String(deal.COMMENTS), FILES:[], _lead_card_field:true,
    });
  }
  await source('openlines',`);
 }
 if(path.endsWith('/collect/normalize.mjs')){
  source=source.replace("if (!validBitrixId(id)) throw new Error('Источник содержит коммуникацию без устойчивого идентификатора');",`const cardField = items === raw.comments && item?._lead_card_field === true
        && validBitrixId(raw.lead?.ID) && String(raw.lead.ID) === String(collection.deal_data?.lead_id)
        && id === 'lead_field_' + String(raw.lead.ID);
      if (!validBitrixId(id) && !cardField) throw new Error('Источник содержит коммуникацию без устойчивого идентификатора');`);
 }
 if(path.endsWith('/rules/closure-policy.mjs')){
  source=source.replace(/export function factoryReason\(deal\) \{[\s\S]*?\n\}/,'export function factoryReason() { return null; } // Причина лида не заменяет доказательства.');
 }
 if(path.endsWith('/process-deal.mjs')){
  const begin=source.indexOf('  if(!analysis.pipeline_error && analysis.multi_agent_analysis?.technical_case===true)');
  const end=source.indexOf('  return {\n    status: analysis.pipeline_error',begin);
  if(begin<0||end<0)throw Error('Technical-case anchor missing');
  source=source.slice(0,begin)+source.slice(end); // Технические лиды сохраняют полный вердикт.
  source=source.replaceAll('...(durableRole ? { roleSessionContext } : {})','...(roleSessionContext ? { roleSessionContext } : {})');
 }
 if(path.endsWith('/agents/index.mjs'))source=source.replace("parsed.judge.technical_case ? 'Техническое обращение — исключено из оценки.'\n      : `${parsed.judge.verdict_reason_short}. ${parsed.judge.exact_reason}`","`${parsed.judge.verdict_reason_short}. ${parsed.judge.exact_reason}`");
 const output=resolve(import.meta.dirname,'core',path.slice('app/src/'.length));
 await mkdir(dirname(output),{recursive:true});await writeFile(output,source);
 manifest.files.push({path:path.slice(8),original_sha256:createHash('sha256').update(original).digest('hex'),sha256:createHash('sha256').update(source).digest('hex')});
}
await writeFile(resolve(import.meta.dirname,'core-manifest.json'),JSON.stringify(manifest,null,2)+'\n');
console.log(JSON.stringify({revision,files:files.size}));
