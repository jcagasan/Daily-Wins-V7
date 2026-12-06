/* Single-owner, opt-in sync. Device keys remain in memory. */
const cloudLocalFields=['pinHash','pinSalt','webauthnId','profile','doneCollapsed'];
let cloudMigration=null;
let cloud={url:'',key:'',revision:null,base:null,busy:false,paused:false,timer:null};
function cloudData(){const copy=JSON.parse(JSON.stringify(state));for(const k of cloudLocalFields)delete copy[k];return copy}
function stable(value){if(Array.isArray(value))return '['+value.map(stable).join(',')+']';if(value&&typeof value==='object')return '{'+Object.keys(value).sort().map(k=>JSON.stringify(k)+':'+stable(value[k])).join(',')+'}';return JSON.stringify(value)}
async function sha(text){return Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256',new TextEncoder().encode(text))),b=>b.toString(16).padStart(2,'0')).join('')}
function validateLocalState(data){const fail=message=>{throw Error('Invalid Daily Wins backup: '+message)};if(!data||typeof data!=='object'||Array.isArray(data)||!Array.isArray(data.tasks)||!Array.isArray(data.lists))fail('tasks and lists must be arrays');const records=(arr,label,isTask=true)=>{if(!Array.isArray(arr))fail(label+' must be an array');const ids=new Set();for(const item of arr){if(!item||typeof item!=='object'||Array.isArray(item))fail('invalid '+label+' record');if(!((typeof item.id==='string'&&item.id.length)||(typeof item.id==='number'&&Number.isFinite(item.id))))fail('invalid '+label+' ID');const key=typeof item.id+':'+item.id;if(ids.has(key))fail('duplicate '+label+' ID');ids.add(key);if(isTask&&(typeof item.text!=='string'||(item.done!==undefined&&typeof item.done!=='boolean')||(item.notes!==undefined&&typeof item.notes!=='string')))fail('invalid '+label+' text, notes or completion state')}};records(data.tasks,'task');records(data.lists,'list',false);for(const list of data.lists){if(typeof list.name!=='string')fail('list name must be text');records(list.items,'list task');for(const key of ['sections','collapsedSections'])if(list[key]!==undefined&&(!Array.isArray(list[key])||!list[key].every(s=>typeof s==='string')))fail('invalid '+key)}for(const name of ['recurringTemplates','nextDayTasks'])if(data[name]!==undefined)records(data[name],name);for(const name of ['history','activeDays','chatLinks'])if(data[name]!==undefined&&!Array.isArray(data[name]))fail(name+' must be an array');if(data.history?.some(h=>!h||typeof h!=='object'||Array.isArray(h)))fail('invalid history record');if(data.activeDays?.some(d=>typeof d!=='string'))fail('invalid active day');return data}
async function protectSnapshot(reason){const raw=localStorage.getItem('dailyWins.v2');if(!raw)throw Error('No existing data to back up');const key='dailyWins.recovery.'+reason+'.'+crypto.randomUUID();try{localStorage.setItem(key,raw);if(localStorage.getItem(key)!==raw)throw Error('Recovery snapshot did not verify')}catch(error){if(error.name!=='QuotaExceededError')throw error;const open=indexedDB.open('dailyWinsRecovery',1);const db=await new Promise((resolve,reject)=>{open.onupgradeneeded=()=>{if(!open.result.objectStoreNames.contains('copies'))open.result.createObjectStore('copies')};open.onsuccess=()=>resolve(open.result);open.onerror=()=>reject(open.error)});await new Promise((resolve,reject)=>{const tx=db.transaction('copies','readwrite');tx.objectStore('copies').put(raw,key);tx.oncomplete=resolve;tx.onerror=()=>reject(tx.error||Error('Backup database write failed'));tx.onabort=()=>reject(tx.error||Error('Backup transaction aborted'))});const verified=await new Promise((resolve,reject)=>{const request=db.transaction('copies','readonly').objectStore('copies').get(key);request.onsuccess=()=>resolve(request.result);request.onerror=()=>reject(request.error)});db.close();if(verified!==raw)throw Error('Recovery database read-back failed')}return {key,raw}}
function downloadJSON(name,value){const url=URL.createObjectURL(new Blob([typeof value==='string'?value:JSON.stringify(value,null,2)],{type:'application/json'}));const a=document.createElement('a');a.href=url;a.download=name;a.click();setTimeout(()=>URL.revokeObjectURL(url),10000)}
function cloudMessage(message){document.querySelector('#cloudStatus').textContent=message}
async function cloudAPI(path,body){const res=await fetch(cloud.url+path,{method:body?'POST':'GET',headers:{Authorization:'Bearer '+cloud.key,...(body?{'Content-Type':'application/json'}:{})},body:body?JSON.stringify(body):undefined,cache:'no-store'});const obj=await res.json();if(!res.ok){const err=Error(obj.error||'Service unavailable');err.status=res.status;throw err}return obj}
function cloudInventory(d){return {tasks:d.tasks.length,lists:d.lists.length,listTasks:d.lists.reduce((n,l)=>n+l.items.length,0),nextDayTasks:d.nextDayTasks.length,recurringTemplates:d.recurringTemplates.length,history:d.history.length,ids:{tasks:d.tasks.map(t=>t.id),lists:d.lists.map(l=>l.id),listTasks:d.lists.map(l=>[l.id,l.items.map(t=>t.id)]),nextDayTasks:d.nextDayTasks.map(t=>t.id),recurringTemplates:d.recurringTemplates.map(t=>t.id)}}}
function checkpoint(remote){const cp={url:cloud.url,revision:remote.revision,base:remote.payload};localStorage.setItem('dailyWins.cloudCheckpoint.v10',JSON.stringify(cp));cloud.revision=cp.revision;cloud.base=cp.base}
function pauseCloud(message){cloud.paused=true;cloudMessage(message);document.querySelector('#cloudConflict').hidden=false}
function scheduleCloudSync(){if(!cloud.key||cloud.paused)return;clearTimeout(cloud.timer);cloud.timer=setTimeout(()=>syncCloud().catch(e=>cloudMessage(e.message)),2000)}
function mergeCloudCopies(base,local,remote){
 const equal=(a,b)=>stable(a)===stable(b);
 const merge=(b,l,r,path)=>{
  if(equal(l,r))return l;
  if(equal(l,b))return r;
  if(equal(r,b))return l;
  if(Array.isArray(l)&&Array.isArray(r)&&Array.isArray(b)){
   // Merge append-only primitive sets, such as active day dates, without discarding either side.
   const primitives=a=>a.every(x=>typeof x==='string'||typeof x==='number'||typeof x==='boolean');
   if(primitives(l)&&primitives(r)&&primitives(b)){
    const unique=a=>new Set(a.map(x=>typeof x+':'+x)).size===a.length;
    if(!unique(l)||!unique(r)||!unique(b))throw Error('Duplicate values at '+path);
    const bset=new Set(b.map(x=>typeof x+':'+x)),ls=new Set(l.map(x=>typeof x+':'+x)),rs=new Set(r.map(x=>typeof x+':'+x));
    for(const k of bset)if(ls.has(k)!==rs.has(k))throw Error('Conflicting date/list removal at '+path);
    return [...l,...r.filter(x=>!ls.has(typeof x+':'+x))];
   }
   const identifiable=a=>a.every(x=>x&&typeof x==='object'&&!Array.isArray(x)&&x.id!==undefined);
   if(!identifiable(l)||!identifiable(r)||!identifiable(b))throw Error('Unmergeable changes at '+path);
   const key=x=>typeof x.id+':'+x.id;
   const bm=new Map(b.map(x=>[key(x),x])),lm=new Map(l.map(x=>[key(x),x])),rm=new Map(r.map(x=>[key(x),x]));
   if(bm.size!==b.length||lm.size!==l.length||rm.size!==r.length)throw Error('Duplicate record IDs at '+path);
   const keys=[...lm.keys(),...rm.keys().filter(k=>!lm.has(k))],out=[];
   for(const k of keys){
    const bv=bm.get(k),lv=lm.get(k),rv=rm.get(k);
    if(lv===undefined){if(bv!==undefined&&!equal(rv,bv))throw Error('Deletion conflicts at '+path);if(bv===undefined)out.push(rv);continue}
    if(rv===undefined){if(bv!==undefined&&!equal(lv,bv))throw Error('Deletion conflicts at '+path);if(bv===undefined)out.push(lv);continue}
    out.push(merge(bv,lv,rv,path+'/'+k))
   }
   return out;
  }
  if(l&&r&&typeof l==='object'&&typeof r==='object'&&!Array.isArray(l)&&!Array.isArray(r)){
   const out={};for(const k of new Set([...Object.keys(b||{}),...Object.keys(l),...Object.keys(r)])){
    const bv=b?.[k],lv=l[k],rv=r[k];
    if(lv===undefined&&rv===undefined)continue;
    if(lv===undefined){if(bv!==undefined&&!equal(rv,bv))throw Error('Deletion conflicts at '+path+'/'+k);if(bv===undefined)out[k]=rv;continue}
    if(rv===undefined){if(bv!==undefined&&!equal(lv,bv))throw Error('Deletion conflicts at '+path+'/'+k);if(bv===undefined)out[k]=lv;continue}
    out[k]=merge(bv,lv,rv,path+'/'+k)
   }return out;
  }
  throw Error('Conflicting edits at '+path);
 };
 return validateLocalState(merge(base,local,remote,'state'));
}
async function receiveCloudCopy(remote, reason, message) {
 const captured=stable(cloudData());
 const connection=cloud;
 const key=cloud.key;
 if(await sha(remote.payload)!==remote.sha256)throw Error('Cloud checksum failed');
 const incoming=validateLocalState(JSON.parse(remote.payload));
 if(captured!==stable(incoming)){
  await protectSnapshot(reason);
  if(connection!==cloud||key!==cloud.key)throw Error('Cloud connection changed; retry sync');
  if(captured!==stable(cloudData()))throw Error('Device changed during backup; retry sync');
  const localFields={};
  for(const field of cloudLocalFields)if(field in state)localFields[field]=state[field];
  const next={...incoming,...localFields};
  localStorage.setItem('dailyWins.v2',JSON.stringify(next));
  state=next;
 }
 if(connection!==cloud||key!==cloud.key)throw Error('Cloud connection changed; retry sync');
 checkpoint(remote);
 if(captured!==stable(incoming))render();
 cloudMessage(message+' · revision '+remote.revision);
}
async function syncCloud(){if(!cloud.key||cloud.busy||cloud.paused)return;cloud.busy=true;try{const remote=await cloudAPI('/v1/state');if(!remote.initialized){cloudMessage('Cloud is empty. Use Verify and migrate a copy; local data is unchanged.');return}if(cloud.base===null){
 await receiveCloudCopy(remote,'before-cloud-link','Cloud copy loaded');
 return;
}

const local=stable(cloudData()),base=stable(JSON.parse(cloud.base)),other=stable(JSON.parse(remote.payload));
if(local!==base&&other!==base&&local!==other){
 let merged;
 try{merged=mergeCloudCopies(JSON.parse(cloud.base),JSON.parse(JSON.stringify(cloudData())),JSON.parse(remote.payload))}
 catch(e){await receiveCloudCopy(remote,'before-cloud-conflict','Cloud copy loaded. Previous device copy backed up');return}
 const captured=JSON.stringify(cloudData());
 await protectSnapshot('before-safe-merge');
 if(captured!==JSON.stringify(cloudData()))throw Error('Device changed during merge; retry');
 const payload=JSON.stringify(merged);
 const result=await cloudAPI('/v1/sync',{expectedRevision:remote.revision,payload,requestId:crypto.randomUUID()});
 if(await sha(result.payload)!==result.sha256||stable(JSON.parse(result.payload))!==stable(merged))throw Error('Merged cloud verification failed');
 const localFields={};for(const k of cloudLocalFields)if(k in state)localFields[k]=state[k];
 state={...merged,...localFields};
 localStorage.setItem('dailyWins.v2',JSON.stringify(state));
 checkpoint(result);render();cloudMessage('Both copies safely merged · revision '+result.revision);return
}
if(local===other){checkpoint(remote);cloudMessage('Synced · revision '+remote.revision);return}
if(local!==base){const sent=JSON.stringify(cloudData());const result=await cloudAPI('/v1/sync',{expectedRevision:remote.revision,payload:sent,requestId:crypto.randomUUID()});if(await sha(result.payload)!==result.sha256)throw Error('Cloud verification failed');checkpoint(result);cloudMessage('Device changes saved · revision '+result.revision)}else{await receiveCloudCopy(remote,'before-cloud-update','Cloud changes received')}}catch(e){if(e.status===409){cloudMessage('Cloud changed during sync. Retrying…');scheduleCloudSync()}else cloudMessage('Sync pending: '+e.message)}finally{cloud.busy=false}}
function mergeRecoveredLists(current, recovered) {
 const mergeById=(live, saved, combine)=>{
  const savedById=new Map(saved.map(item=>[item.id,item]));
  const used=new Set(live.map(item=>item.id));
  return live.map(item=>savedById.has(item.id)?combine(item,savedById.get(item.id)):item)
   .concat(saved.filter(item=>!used.has(item.id)));
 };
 const mergeItem=(live,saved)=>({...saved,...live,...(!live.section&&saved.section?{section:saved.section}:{})});
 const lists=mergeById(current.lists,recovered.lists,(live,saved)=>({
  ...saved,...live,
  sections:[...new Set([...(live.sections||[]),...(saved.sections||[])])],
  items:mergeById(live.items,saved.items,mergeItem)
 }));
 return {...current,lists};
}

async function recoverCloudLists(file){
 const connection=cloud;
 const key=cloud.key;
 const checkConnection=()=>{
  if(connection!==cloud||key!==cloud.key)throw Error('Cloud sign-in changed. Retry recovery.');
 };
 const backup=JSON.parse(await file.text());
 const recovered=validateLocalState(backup.data||backup);
 if(backup.raw!==undefined&&(typeof backup.raw!=='string'||await sha(backup.raw)!==backup.sha256||stable(JSON.parse(backup.raw))!==stable(recovered)))throw Error('Backup checksum or contents do not match');
 checkConnection();
 const remote=await cloudAPI('/v1/state');
 if(!remote.initialized||await sha(remote.payload)!==remote.sha256)throw Error('Could not verify the existing cloud copy');
 const current=validateLocalState(JSON.parse(remote.payload));
 const merged=mergeRecoveredLists(current,recovered);
 validateLocalState(merged);
 if(stable(merged)===stable(current)){cloudMessage('These lists are already in the cloud');return}
 const added=merged.lists.length-current.lists.length;
 if(!confirm('Merge '+recovered.lists.length+' backup lists into the cloud? '+added+' lists will be added. Existing cloud lists and task changes are kept.'))return;
 checkConnection();
 const payload=JSON.stringify(merged);
 const result=await cloudAPI('/v1/sync',{expectedRevision:remote.revision,payload,requestId:crypto.randomUUID()});
 if(await sha(result.payload)!==result.sha256||stable(JSON.parse(result.payload))!==stable(merged))throw Error('Could not verify the recovered cloud revision');
 checkConnection();
 await receiveCloudCopy(result,'before-list-recovery','Backup lists merged into the cloud');
 cloud.paused=false;
}

window.addEventListener('DOMContentLoaded',()=>{
 const el=id=>document.getElementById(id);
 const recoveryInput=el('cloudRecoverFile');
 if(recoveryInput){
  el('cloudRecover').onclick=()=>{
   if(!cloud.key){cloudMessage('Sign in with Google before merging a backup.');return}
   if(!cloud.busy)recoveryInput.click();
  };
  recoveryInput.onchange=async()=>{
   const file=recoveryInput.files[0];
   recoveryInput.value='';
   if(!file||!cloud.key||cloud.busy)return;
   cloud.busy=true;
   try{await recoverCloudLists(file)}
   catch(error){cloudMessage('Backup recovery stopped: '+error.message)}
   finally{cloud.busy=false}
  };
 }
 window.addEventListener('online',scheduleCloudSync);
 document.addEventListener('visibilitychange',()=>{if(!document.hidden)scheduleCloudSync()});
 el('exportBackup').onclick=async()=>{try{const raw=localStorage.getItem('dailyWins.v2');if(!raw)throw Error('No saved Daily Wins data found');downloadJSON('daily-wins-backup-'+new Date().toISOString().slice(0,10)+'.json',{app:'Daily Wins',version:10,exportedAt:new Date().toISOString(),sha256:await sha(raw),raw,data:JSON.parse(raw)});toast('Backup downloaded')}catch(e){alert('Export stopped: '+e.message)}};
 el('importBackup').onclick=()=>el('backupFile').click();
 el('backupFile').onchange=async()=>{try{if(cloud.busy)throw Error('Wait for the current sync to finish');const file=el('backupFile').files[0];if(!file)return;const obj=JSON.parse(await file.text());const data=validateLocalState(obj.data||obj);if(obj.raw!==undefined&&(typeof obj.raw!=='string'||await sha(obj.raw)!==obj.sha256||stable(JSON.parse(obj.raw))!==stable(data)))throw Error('Backup checksum or contents do not match');const raw=obj.raw||JSON.stringify(data);const listTasks=data.lists.reduce((n,l)=>n+l.items.length,0);if(!confirm('Restore '+data.tasks.length+' today tasks, '+data.lists.length+' lists and '+listTasks+' list tasks? This replaces the device copy after creating a recovery snapshot. Cloud sync will be disconnected; the cloud copy will not be replaced.'))return;const savedBeforeRestore=await protectSnapshot('before-manual-restore');if(localStorage.getItem('dailyWins.v2')!==savedBeforeRestore.raw)throw Error('Device changed during backup; retry restore');clearTimeout(cloud.timer);cloud.key='';cloud.paused=true;cloudMigration=null;localStorage.removeItem('dailyWins.googleSession.v1');localStorage.removeItem('dailyWins.googleLogin.v1');localStorage.removeItem('dailyWins.cloudCheckpoint.v10');localStorage.setItem('dailyWins.v2',raw);if(localStorage.getItem('dailyWins.v2')!==raw)throw Error('Restored data did not verify');location.reload()}catch(e){alert('Restore stopped: '+e.message)}finally{el('backupFile').value=''}};
el('cloudURL').value=localStorage.getItem('dailyWins.cloudURL.v10')||'https://daily-wins-v10.joshuac60148.workers.dev';
 el('cloudConnect').onclick=async()=>{if(cloud.busy)return;try{const url=new URL(el('cloudURL').value.trim());if(url.protocol!=='https:'&&!(url.protocol==='http:'&&['localhost','127.0.0.1'].includes(url.hostname)))throw Error('Use an HTTPS service URL');if(url.username||url.password||url.search||url.hash||url.pathname!=='/')throw Error('Use only the service origin');const key=el('cloudKey').value.trim()||(typeof googleActiveSession!=='undefined'&&googleActiveSession?.url===url.origin?googleActiveSession.token:'');if(key.length<32)throw Error('Enter your device key (at least 32 characters)');cloud={url:url.origin,key,revision:null,base:null,busy:false,paused:false,timer:null};const remote=await cloudAPI('/v1/state');localStorage.setItem('dailyWins.cloudURL.v10',cloud.url);let cp;try{cp=JSON.parse(localStorage.getItem('dailyWins.cloudCheckpoint.v10')||'null')}catch{}if(cp?.url===cloud.url){cloud.base=cp.base;cloud.revision=cp.revision}el('cloudKey').value='';el('cloudConflict').hidden=true;cloudMessage(remote.initialized?'Connected. Checking saved checkpoint.':'Connected. Cloud is empty; your device data is untouched.');await syncCloud()}catch(e){cloudMessage(e.message)}};
 el('cloudMigrate').onclick=async()=>{if(cloud.busy)return;try{if(!cloud.key)throw Error('Connect the service first');const snap=await protectSnapshot('before-migration');const digest=await sha(snap.raw);cloudMigration={url:cloud.url,raw:snap.raw,digest,payload:JSON.stringify(cloudData()),requestId:crypto.randomUUID()};downloadJSON('daily-wins-pre-migration.json',{app:'Daily Wins',version:10,sha256:digest,raw:snap.raw,data:JSON.parse(snap.raw)});el('cloudVerifyBackup').hidden=false;cloudMessage('Backup downloaded. Save it somewhere recoverable, then choose Verify saved backup and migrate and select that file. Nothing has been uploaded.')}catch(e){cloudMessage('Backup preparation stopped: '+e.message)}};
 el('cloudVerifyBackup').onclick=()=>{if(!cloud.busy)el('migrationBackupFile').click()};
 el('migrationBackupFile').onchange=async()=>{if(cloud.busy)return;try{const file=el('migrationBackupFile').files[0];if(!file)return;if(!cloud.key||!cloudMigration||cloudMigration.url!==cloud.url)throw Error('Connect the service and prepare a backup first');cloud.busy=true;const backup=JSON.parse(await file.text());if(backup.app!=='Daily Wins'||typeof backup.raw!=='string'||backup.sha256!==cloudMigration.digest||await sha(backup.raw)!==backup.sha256||backup.raw!==cloudMigration.raw||stable(backup.data)!==stable(JSON.parse(backup.raw)))throw Error('Saved backup does not match this device checkpoint. Migration was blocked.');if(JSON.stringify(cloudData())!==cloudMigration.payload)throw Error('Lists changed after backup preparation. Prepare and verify a fresh backup.');if(!confirm('The saved backup matches your device. Upload a copy to the empty Daily Wins cloud and verify its IDs and records?'))return;const payload=cloudMigration.payload;const remote=await cloudAPI('/v1/migrate',{payload,requestId:cloudMigration.requestId,backupSha256:cloudMigration.digest});const verify=await cloudAPI('/v1/state');if(verify.revision!==remote.revision||verify.payload!==payload||await sha(verify.payload)!==verify.sha256)throw Error('Migration read-back verification failed. Sync remains disabled.');const expected=cloudInventory(JSON.parse(payload));if(stable(verify.inventory)!==stable(expected))throw Error('Record counts or typed IDs did not match. Sync remains disabled.');checkpoint(verify);cloud.paused=false;cloudMigration=null;el('cloudVerifyBackup').hidden=true;cloudMessage('Migration verified: '+verify.inventory.tasks+' today tasks, '+verify.inventory.lists+' lists, '+verify.inventory.listTasks+' list tasks; all record counts and IDs match.')}catch(e){cloudMessage('Migration stopped: '+e.message)}finally{cloud.busy=false;el('migrationBackupFile').value=''}};
 el('cloudSync').onclick=()=>{if(cloud.busy){cloudMessage('Sync is already running. Please wait.');return}if(!cloud.key){cloudMessage('Sync cannot start: this session has no active cloud connection. Reconnect using Google sign-in or Advanced connection settings; device and cloud data are unchanged.');return}cloud.paused=false;el('cloudConflict').hidden=true;cloudMessage('Checking device and cloud copies…');syncCloud().catch(e=>cloudMessage('Sync retry stopped: '+e.message))};el('cloudDisconnect').onclick=()=>{clearTimeout(cloud.timer);cloud.key='';cloud.paused=true;cloudMigration=null;el('cloudVerifyBackup').hidden=true;el('cloudKey').value='';cloudMessage('Disconnected. Device and cloud copies retained.')};
 el('cloudReview').onclick=async()=>{try{const remote=await cloudAPI('/v1/state');downloadJSON('daily-wins-conflict-review.json',{local:JSON.parse(localStorage.getItem('dailyWins.v2')),cloud:JSON.parse(remote.payload),base:JSON.parse(cloud.base),cloudRevision:remote.revision})}catch(e){cloudMessage(e.message)}};
 setInterval(()=>{if(!document.hidden)syncCloud()},30000);window.addEventListener('online',()=>syncCloud());
 window.addEventListener('storage',e=>{if(e.key==='dailyWins.v2'){cloud.paused=true;cloud.key='';document.body.textContent='Daily Wins changed in another tab. Reload this tab before editing to protect those changes.'}});
});
