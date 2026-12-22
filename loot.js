/* Loot for a scene: describe where the loot is, get a rollable table from Claude, then refine it together.
   Loads after the main script in index.html and uses its helpers ($, esc, ask, copy, toast, get, set, loot, lootDraw, LT).
   Without Claude (the plain web version) it offers the same prompt to copy and a box to paste the answer. */
{
const MODEL='claude-haiku-5-5'; // the lightest on the DM's Claude plan limits
const SIZES=[4,6,8,10,12,20];
const KINDS=[['mixed','A bit of everything'],['pockets','Pockets and pouches'],['hoard','Treasure hoard'],['gear','Useful gear and supplies'],['clues','Clues and story items'],['magic','Magic items'],['shop','Shop or market stock'],['odd','Strange curiosities']];
const TIERS=[['1-4','Levels 1–4'],['5-10','Levels 5–10'],['11-16','Levels 11–16'],['17-20','Levels 17–20']];
const RICH=[['poor','Poor'],['modest','Modest'],['rich','Rich'],['lavish','Lavish']];
const QUICK=['More story hooks','Less magic','Stranger','More useful in play','Cheaper'];
const blank=()=>({name:'',scene:'',kind:'mixed',tier:'1-4',rich:'modest',size:8,items:[]});
let T=blank(),undo=[],busy=null,hit=-1,sample=null,ready=false,draftT;

const opts=(l,v)=>l.map(([k,n])=>`<option value="${k}"${k==v?' selected':''}>${n}</option>`).join('');
const label=(l,k)=>(l.find(x=>x[0]==k)||l[0])[1];
const clean=x=>({t:String(x?.t??x?.item??(typeof x=='string'?x:'')).trim(),n:String(x?.n??x?.note??'').trim(),keep:!!x?.keep});
const sets=async()=>(await get('lootsets'))||{};
const draft=()=>{clearTimeout(draftT);draftT=setTimeout(()=>set('lootdraft',T),300)};
const mark=()=>{undo.push(JSON.stringify({name:T.name,items:T.items}));if(undo.length>30)undo.shift()};

document.head.insertAdjacentHTML('beforeend',`<style>
.lg{display:grid;grid-template-columns:minmax(0,3fr) minmax(0,2fr);gap:8px 28px;align-items:start}.lg h3{margin:14px 0 6px;color:var(--br)}
@media(max-width:900px){.lg{grid-template-columns:minmax(0,1fr)}}
.lf label{display:flex;flex-direction:column;gap:3px;font-size:13px;color:var(--mu)}.lf textarea{width:100%;font-size:16px;resize:vertical}
.lf .g{display:grid;grid-template-columns:repeat(auto-fit,minmax(130px,1fr));gap:8px;margin:8px 0}.lf select{width:100%}
.lr{display:grid;grid-template-columns:34px minmax(0,1fr);gap:2px 10px;padding:10px 6px;border-bottom:1px solid var(--line)}.lr>b{color:var(--br);font-size:1.2em;text-align:right}
.lr.hit{background:#3a3322;border-radius:6px}.lr p{margin:0;overflow-wrap:anywhere}.lr small{display:block}.lr .tools{margin:6px 0 0;gap:6px}.lr .tools button{min-height:36px;padding:3px 10px;font-size:13px}
.lr button.on{border-color:var(--br);color:var(--br)}.lsay{display:flex;gap:8px;margin:10px 0}.lsay input{flex:1;min-width:0;font-size:16px}#ls [hidden]{display:none}
#ls button:disabled{opacity:.45;cursor:default}#lstat{min-height:1.5em}
</style>`);

/* ---------- prompts ---------- */
const sceneText=()=>`Scene (the DM's words): ${T.scene.trim()}
Kind of loot: ${label(KINDS,T.kind)}
Party: ${label(TIERS,T.tier).toLowerCase()}
Wealth: ${label(RICH,T.rich).toLowerCase()}`;
const RULES=`You help a Dungeon Master write random loot tables for Dungeons & Dragons (2024 rules).
- Every line must belong to this exact scene: who lived, worked or died here, and what they would really have had. A stranger reading the table should be able to guess the place.
- Each line is one result the DM can read aloud: concrete, one sentence, at most 25 words. Put a value in gp, sp or cp in brackets on anything worth selling.
- Vary them: some plain, some useful, one or two memorable. Avoid stock fantasy filler.
- Suit the party's levels and the wealth given. Use real magic items by their official names, only at a fitting rarity, unless the DM asks for homebrew. If you invent a magic item, begin its note with "Homebrew:" and give its rules effect in one line.
- "n" is a private note for the DM, at most 20 words: a hook, a complication or how to use it. Leave it empty when there is nothing worth adding.
- Do not decide facts about the DM's world, such as naming a culprit or a god. Offer such things as a question in the note.`;
const FORMAT=n=>`Reply with only JSON, in this shape, with exactly ${n} items:
{"name":"short table name","items":[{"t":"what the party finds","n":"DM note"}]}`;
const listed=()=>T.items.map((x,i)=>`${i+1}. ${x.keep?'[KEEP] ':''}${x.t}${x.n?' (DM note: '+x.n+')':''}`).join('\n');
const pNew=()=>[RULES,sceneText(),FORMAT(T.size)].join('\n\n');
const pChange=(say,n=T.items.length)=>[RULES,sceneText(),`Current table, "${T.name}":\n${listed()}`,`The DM asks for this change: ${say}`,
 'Return the whole table, in the same order. Copy lines marked [KEEP] exactly, without the mark. Leave alone any other line that the request does not touch.',FORMAT(n)].join('\n\n');
const pSwap=i=>[RULES,sceneText(),`Current table, "${T.name}":\n${listed()}`,`Write one new result to replace number ${i+1}. Make it clearly different from every line above.`,FORMAT(1)].join('\n\n');

/* ---------- answers ---------- */
function take(j,i,want){
 const list=(Array.isArray(j)?j:j?.items||[]).map(clean).filter(x=>x.t).map(x=>({...x,keep:false}));
 if(!list.length)throw{code:'invalid_json'};
 mark();hit=-1;
 if(i!=null){T.items[i]=list[0]}
 else{ // kept lines hold their place whatever came back
  const old=T.items,out=list.slice(0,want);
  old.forEach((x,k)=>{if(!x.keep)return;const at=out.findIndex(o=>o.t==x.t);if(at>=0)out.splice(at,1);while(out.length<k)out.push(null);out.splice(k,0,x)});
  T.items=out.filter(Boolean).slice(0,Math.max(want,old.reduce((m,x,k)=>x.keep?k+1:m,0)));
  if(j?.name&&!old.length)T.name=String(j.name).slice(0,80);
 }
 draft();draw();
}
const WHY={rate_limited:'Claude is busy or your plan limit is reached. Try again later.',session_expired:'Sign in to Claude again, then retry.',refused:'Claude declined that one. Try wording the scene differently.',empty_completion:'Claude sent nothing back. Try again.',invalid_json:'The answer was not a readable table. Try again.'};
const GONE=['not_granted','sampling_disabled','not_declared','capability_disabled','capability_removed'];
async function go(prompt,i,want=T.items.length){
 if(busy)return;
 if(!sample)return byHand(prompt,i,want);
 const c=busy=new AbortController(),n=i!=null?1:want;stat('Thinking about the scene…');draw();
 try{
  const j=await sample.json(prompt,{model:MODEL,modelTier:'default',cache:false,signal:c.signal,onText:({text})=>stat(`Writing line ${Math.max(1,Math.min(n,(text.match(/"t"\s*:/g)||[]).length))} of ${n}…`)});
  busy=null;stat('');take(j,i,want);return true;
 }catch(e){
  busy=null;stat('');
  if(GONE.includes(e?.code)){sample=null;toast('Claude is not allowed in this app right now. You can copy the prompt instead.')}
  else if(e?.code!='cancelled')toast(WHY[e?.code]||'Something interrupted Claude. Try again.');
  draw();
 }
}
async function byHand(prompt,i,want){
 await copy(prompt,'Prompt copied. Paste it into Claude.');
 const d=await ask('Paste the answer from Claude',[{k:'t',label:'The prompt is on your clipboard. Send it to Claude, then paste the whole reply here.',type:'area',value:''}],'Use it');
 if(!d||!d.t.trim())return;
 try{const s=d.t,a=s.indexOf('{'),b=s.lastIndexOf('}');take(JSON.parse(s.slice(a,b+1)),i,want);return true}catch{toast(WHY.invalid_json)}
}

/* ---------- drawing ---------- */
const stat=t=>{const e=$('#lstat');if(e)e.textContent=t};
function frame(){
 $('#ls').innerHTML=`<h3>Loot for a scene</h3><div class="lf"><label for="lscene">Where is this loot, and whose was it?<textarea id="lscene" rows="3" placeholder="A drowned chapel under the harbor. Smugglers used the crypt until something in the water took them.">${esc(T.scene)}</textarea></label>
 <div class="g"><label>Kind<select id="lkind">${opts(KINDS,T.kind)}</select></label><label>Party<select id="ltier">${opts(TIERS,T.tier)}</select></label><label>Wealth<select id="lrich">${opts(RICH,T.rich)}</select></label><label>Die<select id="lsize">${opts(SIZES.map(n=>[n,'d'+n]),T.size)}</select></label></div></div>
 <div class="tools"><button class="pri" data-z="make">Make a table</button><button data-z="stop" hidden>Stop</button><button data-z="new">New scene</button><select id="lsets" aria-label="Saved tables"></select><button class="dg" data-z="del">Delete saved</button></div>
 <div id="lstat" class="mu" role="status"></div><div id="ltab"></div>`;
 drawSets();draw();
}
async function drawSets(){const L=await sets(),k=Object.keys(L).sort();$('#lsets').innerHTML=`<option value="">${k.length?'Open a saved table…':'No saved tables yet'}</option>`+k.map(n=>`<option value="${esc(n)}"${n==T.name?' selected':''}>${esc(n)}</option>`).join('');$('#ls [data-z=del]').hidden=!k.length}
function draw(){
 const say=$('#lsay')?.value||'',n=T.items.length;
 $('#ltab').innerHTML=!n?(ready&&!sample?'<p class="mu">Claude is not connected in this version, so Make a table gives you a prompt to paste into Claude and a box for the answer. You can also <button data-z="add">write lines yourself</button></p>':'<p class="mu">Describe the scene and Claude drafts a table you can then change together. You can also <button data-z="add">write lines yourself</button></p>')
 :`<div class="tools"><h3 style="flex:1;margin:6px 0">${esc(T.name||'Untitled table')}</h3><button class="pri" data-z="roll">Roll d${n}</button><button data-z="save">Save</button><button data-z="undo"${undo.length?'':' disabled'}>Undo</button><button data-z="md">Copy table</button></div>
 ${T.items.map((x,i)=>`<div class="lr${i==hit?' hit':''}"><b>${i+1}</b><div><p>${esc(x.t)}</p>${x.n?`<small>DM: ${esc(x.n)}</small>`:''}<div class="tools"><button data-z="pile" data-i="${i}">Add to pile</button><button data-z="keep" data-i="${i}" class="${x.keep?'on':''}" aria-pressed="${x.keep}">${x.keep?'Kept':'Keep'}</button><button data-z="swap" data-i="${i}"${x.keep?' disabled':''}>Swap</button><button data-z="edit" data-i="${i}">Edit</button><button class="dg" data-z="rm" data-i="${i}" aria-label="Remove line ${i+1}">✕</button></div></div></div>`).join('')}
 <div class="lsay"><input id="lsay" autocomplete="off" aria-label="What should change?" placeholder="What should change? “Tie it to the cult”" value="${esc(say)}"><button class="pri" data-z="change">Change it</button></div>
 <div class="tools">${QUICK.map(q=>`<button data-z="quick" data-q="${q}">${q}</button>`).join('')}<button data-z="add">+ Own line</button></div>`;
 $$('#ls [data-z]').forEach(b=>{if(b.dataset.z=='stop')b.hidden=!busy;else if(busy)b.disabled=true;else if(!b.closest('#ltab'))b.disabled=false});$('#lsets').disabled=!!busy;
}

/* ---------- actions ---------- */
const need=()=>{if(T.scene.trim())return true;toast('Describe the scene first');$('#lscene').focus()};
const line=(x={},t='Add a line')=>ask(t,[{k:'t',label:'What the party finds',type:'area',value:x.t||''},{k:'n',label:'DM note (optional)',value:x.n||''}],'Save');
const A={
 make(){if(need())go(T.items.some(x=>x.keep)?pChange('Write fresh results for every line that is not marked [KEEP], to suit the scene as described now.',T.size):pNew(),null,T.size)},
 stop(){busy?.abort()},
 async change(){const e=$('#lsay'),v=e.value.trim();if(!v)return e.focus();if(need()&&await go(pChange(v)))$('#lsay').value=''},
 quick(i,b){if(need())go(pChange(b.dataset.q))},
 swap(i){if(need())go(pSwap(i),i)},
 keep(i){T.items[i].keep=!T.items[i].keep},
 async edit(i){const d=await line(T.items[i],'Edit line '+(i+1));if(!d||!d.t.trim())return;mark();Object.assign(T.items[i],{t:d.t.trim(),n:d.n.trim()})},
 async add(){const d=await line();if(!d||!d.t.trim())return;mark();T.items.push({t:d.t.trim(),n:d.n.trim(),keep:true})},
 rm(i){mark();T.items.splice(i,1);hit=-1},
 undo(){const u=undo.pop();if(u){Object.assign(T,JSON.parse(u));hit=-1}},
 roll(){hit=Math.floor(Math.random()*T.items.length);loot.push(T.items[hit].t);toast(`Rolled ${hit+1}. Added to the pile`)},
 pile(i){loot.push(T.items[i].t);toast('Added to the pile')},
 async save(){const d=await ask('Save this table',[{k:'n',label:'Name (an existing name is replaced)',value:T.name}],'Save');if(!d||!d.n.trim())return;T.name=d.n.trim();const L=await sets();L[T.name]=structuredClone(T);await set('lootsets',L);drawSets();toast('Saved '+T.name)},
 async del(){const k=$('#lsets').value;if(!k)return toast('Pick a saved table first');if(!(await ask('Delete "'+k+'"?',[],'Delete')))return;const L=await sets();delete L[k];await set('lootsets',L);drawSets()},
 async new(){if(T.items.length&&!(await ask('Start a new scene? Lines you have not saved are lost.',[],'Start new')))return;T={...blank(),tier:T.tier,size:T.size};undo=[];hit=-1;frame()},
 md(){const c=s=>s.replace(/\|/g,'\\|').replace(/\n/g,' ');copy(`### ${T.name||'Loot table'}\n${T.scene.trim()?'*'+T.scene.trim().replace(/\n+/g,' ')+'*\n':''}\n| d${T.items.length} | Loot | DM note |\n| :-: | :-- | :-- |\n`+T.items.map((x,i)=>`| ${i+1} | ${c(x.t)} | ${c(x.n)} |\n`).join(''),'Table copied')}
};
$('#ls').addEventListener('click',async e=>{const b=e.target.closest('[data-z]');if(!b||b.disabled)return;const z=b.dataset.z;if(busy&&z!='stop')return;await A[z](+b.dataset.i,b);if(['stop','del','md'].includes(z))return;draft();draw();lootDraw()});
$('#ls').addEventListener('input',e=>{const k={lscene:'scene',lkind:'kind',ltier:'tier',lrich:'rich',lsize:'size'}[e.target.id];if(!k)return;T[k]=k=='size'?+e.target.value:e.target.value;draft()});
$('#ls').addEventListener('change',async e=>{if(e.target.id!='lsets'||!e.target.value)return;const t=(await sets())[e.target.value];if(!t)return;
 if(T.items.length&&!(await ask('Open "'+e.target.value+'"? Changes you have not saved to the current table are lost.',[],'Open')))return drawSets();
 T={...blank(),...structuredClone(t)};undo=[];hit=-1;draft();frame()});
$('#ls').addEventListener('keydown',e=>{if(e.key=='Enter'&&e.target.id=='lsay'){e.preventDefault();$('#ls [data-z=change]').click()}});

(async()=>{const d=await get('lootdraft').catch(()=>null);if(d?.items)T={...blank(),...d,items:d.items.map(clean)};frame();
 try{sample=await window.claude?.use?.('sample')||null}catch{}
 ready=true;if(!busy)draw()})();
}
