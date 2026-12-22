/* Loot for a scene: describe where the loot is and Claude stocks four value tiers for it (the same four as loot-tables.js).
   The DM picks the tier from the player's check, so one roll never swings from junk to a magic item. Found lines do not repeat.
   Loads after the main script in index.html and uses its helpers ($, esc, ask, copy, toast, get, set, loot, lootDraw).
   Without Claude (the plain web version) it offers the same prompt to copy and a box to paste the answer. */
{
const MODEL='claude-haiku-5-5'; // the lightest on the DM's Claude plan limits
const TV=[['pocket','Pocket Trash'],['salvage','Salvage'],['minor','Minor Cache'],['major','Major Hoard']];
const SIZES={room:['A room or two',{pocket:6,salvage:5,minor:4,major:2}],site:['A whole site',{pocket:12,salvage:10,minor:6,major:3}]};
const KINDS=[['mixed','A bit of everything'],['pockets','Pockets and pouches'],['hoard','Treasure hoard'],['gear','Useful gear and supplies'],['clues','Clues and story items'],['magic','Magic items'],['shop','Shop or market stock'],['odd','Strange curiosities']];
const TIERS=[['1-4','Levels 1–4'],['5-10','Levels 5–10'],['11-16','Levels 11–16'],['17-20','Levels 17–20']];
const WORTH={'1-4':['25 to 150 gp','250 to 1,000 gp, or one uncommon magic item'],'5-10':['100 to 500 gp','1,000 to 5,000 gp, or one uncommon or rare magic item'],'11-16':['500 to 2,500 gp','5,000 to 20,000 gp, or one rare or very rare magic item'],'17-20':['2,000 to 10,000 gp','20,000 gp or more, or one very rare or legendary magic item']};
const QUICK=['More story hooks','Less magic','Stranger','More useful in play','Cheaper'];
const blank=()=>({name:'',scene:'',kind:'mixed',tier:'1-4',size:'room',show:true,items:[]});
let T=blank(),undo=[],busy=null,hit=null,sample=null,ready=false,draftT;

const opts=(l,v)=>l.map(([k,n])=>`<option value="${k}"${k==v?' selected':''}>${n}</option>`).join('');
const label=(l,k)=>(l.find(x=>x[0]==k)||l[0])[1];
const worth=t=>{const m=String(t).match(/([\d,]+)\s*gp/),g=m?+m[1].replace(/,/g,''):0;return g<1?'pocket':g<=50?'salvage':g<=500?'minor':'major'};
const clean=x=>{const t=String(x?.t??x?.item??(typeof x=='string'?x:'')).trim();return{v:TV.some(v=>v[0]==x?.v)?x.v:worth(t),t,n:String(x?.n??x?.note??'').trim(),keep:!!x?.keep,used:!!x?.used}};
const load=d=>({...blank(),...d,size:SIZES[d.size]?d.size:'room',items:(d.items||[]).map(clean).filter(x=>x.t)}); // also reads tables saved before tiers
const inTier=(v,l=T.items)=>l.filter(x=>x.v==v),left=v=>inTier(v).filter(x=>!x.used),tally=()=>Object.fromEntries(TV.map(([v])=>[v,inTier(v).length]));
const sets=async()=>(await get('lootsets'))||{};
const draft=()=>{clearTimeout(draftT);draftT=setTimeout(()=>set('lootdraft',T),300)};
const mark=()=>{undo.push(JSON.stringify({name:T.name,items:T.items}));if(undo.length>30)undo.shift()};

document.head.insertAdjacentHTML('beforeend',`<style>
.lg{display:grid;grid-template-columns:minmax(0,3fr) minmax(0,2fr);gap:8px 28px;align-items:start}.lg h3{margin:14px 0 6px;color:var(--br)}
@media(max-width:900px){.lg{grid-template-columns:minmax(0,1fr)}}
.lf label{display:flex;flex-direction:column;gap:3px;font-size:13px;color:var(--mu)}.lf textarea{width:100%;font-size:16px;resize:vertical}
.lf .g{display:grid;grid-template-columns:repeat(auto-fit,minmax(130px,1fr));gap:8px;margin:8px 0}.lf select{width:100%}
.lr{padding:10px 0;border-bottom:1px solid var(--line)}.lr p{margin:0;overflow-wrap:anywhere}.lr small{display:block}.lr .tools{margin:6px 0 0;gap:6px}.lr .tools button{min-height:36px;padding:3px 10px;font-size:13px}
.lr button.on{border-color:var(--br);color:var(--br)}.lsay{display:flex;gap:8px;margin:10px 0}.lsay input{flex:1;min-width:0;font-size:16px}#ls [hidden]{display:none}.lbt{display:grid;grid-template-columns:repeat(auto-fit,minmax(130px,1fr));gap:8px;margin:10px 0}.lbt button{min-height:60px;font-weight:600}.lbt small{display:block;font-weight:400;color:inherit}
.lhit{background:#3a3322;border-radius:8px;padding:12px 14px;margin:10px 0}.lhit p{margin:2px 0 4px;font-size:1.15em;overflow-wrap:anywhere}.lr.used p{color:var(--mu);text-decoration:line-through}.lth{display:flex;align-items:center;gap:10px;margin-top:16px}.lth h4{margin:0;flex:1;color:var(--br)}#lsc>summary{cursor:pointer;padding:10px 0;color:var(--mu)}
#ls button:disabled{opacity:.45;cursor:default}#lstat{min-height:1.5em}
</style>`);

/* ---------- prompts ---------- */
const sceneText=()=>`Scene (the DM's words): ${T.scene.trim()}
Leaning: ${label(KINDS,T.kind)}
Party: ${label(TIERS,T.tier).toLowerCase()}`;
const rules=()=>`You help a Dungeon Master stock a scene with loot for Dungeons & Dragons (2024 rules). When a character searches, the DM picks a value tier from how well they rolled and gets one random line from it. So every line must sit squarely inside its tier:
- "pocket" (Pocket Trash): worth under 1 gp or nothing. Junk, crumbs, keepsakes, small oddities. Never magical.
- "salvage" (Salvage): ordinary, usable things and small valuables, 1 to 50 gp. Tools, supplies, weapons, small coin. Never magical.
- "minor" (Minor Cache): a real find, ${WORTH[T.tier][0]}. Valuables, good coin, or a consumable such as a potion or scroll. No permanent magic items.
- "major" (Major Hoard): the prize of the place, ${WORTH[T.tier][1]}.
Rules for every line:
- It belongs to this exact scene: who lived, worked or died here, and what they would really have had. A stranger reading the list should be able to guess the place.
- It is one find the DM can read aloud: concrete, one sentence, at most 25 words, with its value in brackets if it could be sold.
- The players search everything, so make even the junk fun: varied, specific, sometimes useful or telling. Avoid stock fantasy filler. No two lines alike.
- Use real magic items by their official names unless the DM asks for homebrew. If you invent one, begin its note with "Homebrew:" and give its rules effect in one line.
- "n" is a private note for the DM, at most 20 words: a hook, a complication or how to use it. Leave it empty when there is nothing worth adding.
- Do not decide facts about the DM's world, such as naming a culprit or a god. Offer such things as a question in the note.`;
const format=w=>`Reply with only JSON in this shape, with exactly ${TV.filter(([v])=>w[v]).map(([v])=>w[v]+' "'+v+'"').join(', ')} items:
{"name":"short name for this place","items":[{"v":"pocket","t":"what the party finds","n":"DM note"}]}`;
const listed=()=>TV.map(([v])=>v+':\n'+inTier(v).map(x=>`- ${x.keep||x.used?'[KEEP] ':''}${x.t}${x.n?' (DM note: '+x.n+')':''}`).join('\n')).join('\n');
const pNew=()=>[rules(),sceneText(),format(SIZES[T.size][1])].join('\n\n');
const pChange=(say,w=tally())=>[rules(),sceneText(),`Current loot, "${T.name}":\n${listed()}`,`The DM asks for this change: ${say}`,
 'Return all the loot, tier by tier, in the same order. Copy lines marked [KEEP] exactly, without the mark. Leave alone any other line that the request does not touch.',format(w)].join('\n\n');
const pMore=(v,n)=>[rules(),sceneText(),`Loot already here:\n${listed()}`,`Write ${n} new "${v}" find${n>1?'s':''}, clearly different from every line above.`,format({[v]:n})].join('\n\n');

/* ---------- answers ---------- */
/* mode: {want} fills every tier to its count; {more:v} adds to one tier; {swap:x} replaces one line. Kept and already found lines never change. */
function take(j,m){
 const list=(Array.isArray(j)?j:j?.items||[]).map(clean).filter(x=>x.t).map(x=>({...x,keep:false,used:false}));
 if(!list.length)throw{code:'invalid_json'};
 mark();
 if(m.swap){const at=T.items.indexOf(m.swap);if(at>=0)T.items[at]={...list[0],v:m.swap.v}}
 else if(m.more)T.items.push(...list.map(x=>({...x,v:m.more})));
 else{
  T.items=TV.flatMap(([v])=>{const old=inTier(v),locked=old.filter(x=>x.keep||x.used),fresh=inTier(v,list).filter(x=>!locked.some(o=>o.t==x.t));
   const out=old.map(x=>x.keep||x.used?x:fresh.shift()||x);
   while(out.length<m.want[v]&&fresh.length)out.push(fresh.shift());
   for(let i=out.length-1;i>=0&&out.length>m.want[v];i--)if(!out[i].keep&&!out[i].used)out.splice(i,1);
   return out});
  if(j?.name&&(m.fresh||!T.name))T.name=String(j.name).slice(0,80);
 }
 draft();draw();
}
const WHY={rate_limited:'Claude is busy or your plan limit is reached. Try again later.',session_expired:'Sign in to Claude again, then retry.',refused:'Claude declined that one. Try wording the scene differently.',empty_completion:'Claude sent nothing back. Try again.',invalid_json:'The answer was not a readable table. Try again.'};
const GONE=['not_granted','sampling_disabled','not_declared','capability_disabled','capability_removed'];
async function go(prompt,m,n){
 if(busy)return;
 if(!sample)return byHand(prompt,m);
 const c=busy=new AbortController();stat('Thinking about the scene…');draw();
 try{
  const j=await sample.json(prompt,{model:MODEL,modelTier:'default',cache:false,signal:c.signal,onText:({text})=>stat(`Writing find ${Math.max(1,Math.min(n,(text.match(/"t"\s*:/g)||[]).length))} of ${n}…`)});
  busy=null;stat('');take(j,m);return true;
 }catch(e){
  busy=null;stat('');
  if(GONE.includes(e?.code)){sample=null;toast('Claude is not allowed in this app right now. You can copy the prompt instead.')}
  else if(e?.code!='cancelled')toast(WHY[e?.code]||'Something interrupted Claude. Try again.');
  draw();
 }
}
async function byHand(prompt,m){
 await copy(prompt,'Prompt copied. Paste it into Claude.');
 const d=await ask('Paste the answer from Claude',[{k:'t',label:'The prompt is on your clipboard. Send it to Claude, then paste the whole reply here.',type:'area',value:''}],'Use it');
 if(!d||!d.t.trim())return;
 try{const s=d.t,a=s.indexOf('{'),b=s.lastIndexOf('}');take(JSON.parse(s.slice(a,b+1)),m);return true}catch{toast(WHY.invalid_json)}
}

/* ---------- drawing ---------- */
const stat=t=>{const e=$('#lstat');if(e)e.textContent=t};
function frame(){
 $('#ls').innerHTML=`<h3>Loot for a scene</h3><details id="lsc"${T.items.length?'':' open'}><summary>Scene and saved scenes</summary><div class="lf"><label for="lscene">Where are they searching, and whose place was it?<textarea id="lscene" rows="3" placeholder="A drowned chapel under the harbor. Smugglers used the crypt until something in the water took them.">${esc(T.scene)}</textarea></label>
 <div class="g"><label>Leaning<select id="lkind">${opts(KINDS,T.kind)}</select></label><label>Party<select id="ltier">${opts(TIERS,T.tier)}</select></label><label>How much to search<select id="lsize">${opts(Object.entries(SIZES).map(([k,x])=>[k,x[0]]),T.size)}</select></label></div></div>
 <div class="tools"><button class="pri" data-z="make">Stock this scene</button><button data-z="new">New scene</button><select id="lsets" aria-label="Saved scenes"></select><button class="dg" data-z="del">Delete saved</button></div></details>
 <div class="tools"><span id="lstat" class="mu" role="status"></span><button data-z="stop" hidden>Stop</button></div><div id="ltab"></div>`;
 drawSets();draw();
}
async function drawSets(){const L=await sets(),k=Object.keys(L).sort();$('#lsets').innerHTML=`<option value="">${k.length?'Open a saved scene…':'No saved scenes yet'}</option>`+k.map(n=>`<option value="${esc(n)}"${n==T.name?' selected':''}>${esc(n)}</option>`).join('');$('#ls [data-z=del]').hidden=!k.length}
const row=(x,i)=>`<div class="lr${x.used?' used':''}"><p>${esc(x.t)}</p>${x.n?`<small>DM: ${esc(x.n)}</small>`:''}<div class="tools">${x.used?`<button data-z="back" data-i="${i}">Put back</button>`:`<button data-z="give" data-i="${i}">Give this</button><button data-z="keep" data-i="${i}" class="${x.keep?'on':''}" aria-pressed="${x.keep}">${x.keep?'Kept':'Keep'}</button><button data-z="swap" data-i="${i}"${x.keep?' disabled':''}>Swap</button>`}<button data-z="edit" data-i="${i}">Edit</button><button class="dg" data-z="rm" data-i="${i}" aria-label="Remove this find">✕</button></div></div>`;
function draw(){
 const say=$('#lsay')?.value||'';if(hit&&!T.items.includes(hit))hit=null;
 $('#ltab').innerHTML=!T.items.length?`<p class="mu">${ready&&!sample?'Claude is not connected in this version, so Stock this scene gives you a prompt to paste into Claude and a box for the answer.':'Describe the place and Claude stocks all four of your loot tiers for it. In play, pick the tier that fits the player’s check.'} You can also <button data-z="add">write finds yourself</button></p>`
 :`<div class="tools"><h3 style="flex:1;margin:6px 0">${esc(T.name||'Untitled scene')}</h3><button data-z="save">Save</button><button data-z="md">Copy all</button></div>
 <div class="lbt">${TV.map(([v,n])=>{const k=left(v).length;return`<button class="pri" data-z="roll" data-v="${v}">${n}<small>${k?k+' left':'Empty, get more'}</small></button>`}).join('')}</div>
 ${hit?`<div class="lhit" role="status"><small>${label(TV,hit.v)}</small><p>${esc(hit.t)}</p>${hit.n?`<small>DM: ${esc(hit.n)}</small>`:''}<div class="tools"><button data-z="back" data-i="${T.items.indexOf(hit)}">Put back</button></div></div>`:''}
 <div class="lsay"><input id="lsay" autocomplete="off" aria-label="What should change?" placeholder="What should change? “Tie it to the cult”" value="${esc(say)}"><button class="pri" data-z="change">Change it</button></div>
 <div class="tools">${QUICK.map(q=>`<button data-z="quick" data-q="${q}">${q}</button>`).join('')}</div>
 <div class="tools"><button data-z="show">${T.show?'Hide the lists':'Show the lists'}</button><button data-z="undo"${undo.length?'':' disabled'}>Undo change</button><button data-z="reset"${T.items.some(x=>x.used)?'':' disabled'}>Put everything back</button></div>
 ${T.show?TV.map(([v,n])=>`<div class="lth"><h4>${n}</h4><button data-z="more" data-v="${v}">Get more</button><button data-z="add" data-v="${v}">+ Own</button></div>${T.items.map((x,i)=>x.v==v?row(x,i):'').join('')||'<p class="mu">Nothing here yet.</p>'}`).join(''):''}`;
 $$('#ls [data-z]').forEach(b=>{if(b.dataset.z=='stop')b.hidden=!busy;else if(busy)b.disabled=true;else if(!b.closest('#ltab'))b.disabled=false});$('#lsets').disabled=!!busy;
}

/* ---------- actions ---------- */
const need=()=>{if(T.scene.trim())return true;toast('Describe the scene first');$('#lscene').focus()};
const line=(x={},t='Add a find')=>ask(t,[{k:'t',label:'What the party finds',type:'area',value:x.t||''},{k:'n',label:'DM note (optional)',value:x.n||''},{k:'v',label:'Tier',type:'select',opts:[...TV].sort((a,b)=>(b[0]==x.v)-(a[0]==x.v))}],'Save');
const total=w=>Object.values(w).reduce((a,b)=>a+b,0),MORE={pocket:6,salvage:5,minor:3,major:2};
const give=x=>{x.used=true;hit=x;loot.push(x.t)},pick=v=>{const l=left(v);if(l.length)give(l[Math.floor(Math.random()*l.length)]);return l.length};
const unpile=x=>{x.used=false;const k=loot.lastIndexOf(x.t);if(k>=0)loot.splice(k,1);if(hit==x)hit=null};
const change=say=>{const w=tally();return go(pChange(say),{want:w},total(w))};
const A={
 async make(){if(!need())return;const w=SIZES[T.size][1],k=T.items.some(x=>x.keep||x.used);if(await go(k?pChange('Write fresh finds for every line that is not marked [KEEP], to suit the scene as described now.',w):pNew(),{want:w,fresh:!k},total(w)))$('#lsc').open=false},
 stop(){busy?.abort()},
 async change(){const e=$('#lsay'),v=e.value.trim();if(!v)return e.focus();if(need()&&await change(v))$('#lsay').value=''},
 quick(i,b){if(need())return change(b.dataset.q)},
 swap(i){const x=T.items[i];if(need())return go(pMore(x.v,1),{swap:x},1)},
 more(i,b){const v=b.dataset.v;if(need())return go(pMore(v,MORE[v]),{more:v},MORE[v])},
 async roll(i,b){const v=b.dataset.v;if(!pick(v)&&await A.more(i,b))pick(v)},
 give(i){give(T.items[i])},
 back(i){unpile(T.items[i])},
 reset(){T.items.forEach(x=>x.used=false);hit=null;toast('All finds are available again')},
 show(){T.show=!T.show},
 keep(i){T.items[i].keep=!T.items[i].keep},
 async edit(i){const d=await line(T.items[i],'Edit this find');if(!d||!d.t.trim())return;mark();Object.assign(T.items[i],{t:d.t.trim(),n:d.n.trim(),v:d.v})},
 async add(i,b){const d=await line({v:b.dataset.v});if(!d||!d.t.trim())return;mark();T.items.push({t:d.t.trim(),n:d.n.trim(),v:d.v,keep:true,used:false})},
 rm(i){mark();T.items.splice(i,1)},
 undo(){const u=undo.pop();if(u){const f=new Set(T.items.filter(x=>x.used).map(x=>x.t));Object.assign(T,JSON.parse(u));T.items.forEach(x=>x.used=f.has(x.t));hit=null}},
 async save(){const d=await ask('Save this scene',[{k:'n',label:'Name (an existing name is replaced)',value:T.name}],'Save');if(!d||!d.n.trim())return;T.name=d.n.trim();const L=await sets();L[T.name]=structuredClone(T);await set('lootsets',L);drawSets();toast('Saved '+T.name)},
 async del(){const k=$('#lsets').value;if(!k)return toast('Pick a saved scene first');if(!(await ask('Delete "'+k+'"?',[],'Delete')))return;const L=await sets();delete L[k];await set('lootsets',L);drawSets()},
 async new(){if(T.items.length&&!(await ask('Start a new scene? Finds you have not saved are lost.',[],'Start new')))return;T={...blank(),tier:T.tier,size:T.size};undo=[];hit=null;frame()},
 md(){const c=s=>s.replace(/\|/g,'\\|').replace(/\n/g,' ');copy(`### ${T.name||'Scene loot'}\n${T.scene.trim()?'*'+T.scene.trim().replace(/\n+/g,' ')+'*\n':''}`+TV.map(([v,n])=>inTier(v).length?`\n#### ${n}\n\n| d${inTier(v).length} | Loot | DM note |\n| :-: | :-- | :-- |\n`+inTier(v).map((x,i)=>`| ${i+1} | ${c(x.t)} | ${c(x.n)} |\n`).join(''):'').join(''),'Scene loot copied')}
};
$('#ls').addEventListener('click',async e=>{const b=e.target.closest('[data-z]');if(!b||b.disabled)return;const z=b.dataset.z;if(busy&&z!='stop')return;await A[z](+b.dataset.i,b);if(['stop','del','md'].includes(z))return;draft();draw();lootDraw()});
$('#ls').addEventListener('input',e=>{const k={lscene:'scene',lkind:'kind',ltier:'tier',lsize:'size'}[e.target.id];if(!k)return;T[k]=e.target.value;draft()});
$('#ls').addEventListener('change',async e=>{if(e.target.id!='lsets'||!e.target.value)return;const t=(await sets())[e.target.value];if(!t)return;
 if(T.items.length&&!(await ask('Open "'+e.target.value+'"? Changes you have not saved to the current scene are lost.',[],'Open')))return drawSets();
 T=load(structuredClone(t));undo=[];hit=null;draft();frame()});
$('#ls').addEventListener('keydown',e=>{if(e.key=='Enter'&&e.target.id=='lsay'){e.preventDefault();$('#ls [data-z=change]').click()}});

(async()=>{const d=await get('lootdraft').catch(()=>null);if(d?.items)T=load(d);frame();
 try{sample=await window.claude?.use?.('sample')||null}catch{}
 ready=true;if(!busy)draw()})();
}
