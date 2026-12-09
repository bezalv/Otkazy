const $=id=>document.getElementById(id);let jobs=[],next=null;
const statusNames={queued:'В очереди',running:'Собираем материалы',collected:'Материалы собраны',waiting:'Ожидание записи',blocked:'Разбор не завершён',needs_review:'Нужна проверка',obsolete:'Лид изменил стадию',done:'Готово'};
const when=s=>new Intl.DateTimeFormat('ru-RU',{dateStyle:'short',timeStyle:'short',timeZone:'Asia/Novosibirsk'}).format(new Date(s));
const node=(tag,text,cls)=>{const n=document.createElement(tag);if(text!=null)n.textContent=text;if(cls)n.className=cls;return n;};
const needsReview=j=>['blocked','needs_review'].includes(j.status)||j.result?.verdict==='недостаточно_данных';
async function request(url){const r=await fetch(url,{cache:'no-store'});if(!r.ok)throw Error('Не удалось загрузить данные');return r.json();}
function render(){
 $('more-wrap').hidden=!next;
 const filter=$('filter').value,filtered=jobs.filter(j=>filter==='all'||(filter==='technical'?j.result?.technical_case:filter==='review'?needsReview(j):j.result?.verdict===filter));
 $('empty').hidden=jobs.length>0;$('table-wrap').hidden=jobs.length===0;$('rows').replaceChildren();
 for(const j of filtered){const r=j.result||{},tr=node('tr'),lead=node('td');lead.append(node('span',r.title||`Лид №${j.lead_id}`,'lead-title'));
  const a=node('a',`№ ${j.lead_id} ↗`,'lead-id');a.href=`https://dinalnsk.bitrix24.ru/crm/lead/details/${j.lead_id}/`;a.target='_blank';a.rel='noopener noreferrer';lead.append(a);tr.append(lead,node('td',r.reason||'—'));
  const state=node('td'),label=r.verdict==='недостаточно_данных'?'Недостаточно данных':r.verdict||statusNames[j.status]||j.status;
  state.append(node('span',label,'pill '+(r.verdict==='неправомерен'?'bad':r.verdict==='правомерен'?'good':needsReview(j)?'wait':'')));
  if(r.technical_case)state.append(node('div','Техническое обращение','lead-id'));tr.append(state,node('td',when(j.lose_date)));
  const action=node('td'),button=node('button','Подробнее');button.onclick=()=>show(j.id);action.append(button);tr.append(action);$('rows').append(tr);
 }
 if(jobs.length&&!filtered.length){const tr=node('tr'),td=node('td','В этой категории пока нет проверок.');td.colSpan=5;tr.append(td);$('rows').append(tr);}
}
async function show(id){
 try{const {job,artifacts}=await request(`/api/jobs/${id}`),r=job.result||{};const box=$('detail-body');box.replaceChildren();$('detail-title').textContent=`Лид №${job.lead_id}`;
  const judge=r.analysis?.multi_agent_analysis;box.append(node('p',judge?.exact_reason||job.error||'Материалы собраны. Вердикт появится после проверки модели.'));
  if(r.counts)box.append(node('p',`Звонков: ${r.counts.calls||0} · комментариев: ${r.counts.comments||0} · сессий переписки: ${r.counts.sessions||0}`));
  for(const a of artifacts){const d=node('details');d.append(node('summary',({raw_collection:'Исходные материалы',judge_input:'Доказательства для анализа',transcript:'Расшифровка',communications:'Переписка и звонки',analysis_result:'Полный результат'}[a.type]||a.type)),node('pre',JSON.stringify(a.payload,null,2)));box.append(d);}
  $('detail').showModal();
 }catch(e){$('error').textContent=e.message;$('error').hidden=false;}
}
async function refresh(){try{const [s,j]=await Promise.all([request('/api/status'),request('/api/jobs')]);jobs=j.items;next=j.next;for(const key of ['total','unlawful','lawful','review'])$(key).textContent=s.stats[key];$('connection').textContent=s.worker_busy?'Идёт проверка':'Приложение доступно';$('error').hidden=true;render();}catch{$('connection').textContent='Нет связи';$('error').textContent='Не удалось обновить данные. Последний доступный результат сохранён на экране.';$('error').hidden=false;}}
$('more').onclick=async()=>{if(!next)return;$('more').disabled=true;try{const page=await request('/api/jobs?cursor='+encodeURIComponent(next));const seen=new Set(jobs.map(j=>j.id));jobs.push(...page.items.filter(j=>!seen.has(j.id)));next=page.next;render();}catch{$('error').textContent='Не удалось загрузить следующую страницу.';$('error').hidden=false;}finally{$('more').disabled=false;}};
$('filter').onchange=render;$('close').onclick=()=>$('detail').close();refresh();setInterval(()=>{if(jobs.length<=50&&!$('detail').open)refresh();},15000);
