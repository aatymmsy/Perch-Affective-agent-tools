import { Card, Archive } from './tavern-codecs.mjs';
import { createTavernSlot } from './tavern-store.mjs';
import { isPhoneGame } from './chat-spaces.mjs';
import { phoneSlotNumber } from './store.mjs';

const object = value => value && typeof value === 'object' && !Array.isArray(value);
const label = filename => String(filename || '').split(/[\\/]/).pop().replace(/\.jsonl?$/i,'').trim().slice(0,100);

// Native saves keep their fields. Missing, foreign and ambiguous numbers
// always get a separate desktop identity, never a guessed replacement target.
function asSave(value) {
  if (!object(value)) return;
  const raw = value.save?.data?.gameData ? value.save : value;
  const data = object(raw.data) ? raw.data : raw;
  const partial = object(data.prompts) && !data.prompt_order || Array.isArray(data.diary);
  if (data.gameData == null && !partial) return;
  const save = raw.data ? {...raw} : {version:raw.version, slotId:raw.slotId};
  save.data = {...data,gameData:data.gameData ?? {version:'1.0.0'},prompts:data.prompts??{},
    diary:Array.isArray(data.diary) ? data.diary.map(row=>typeof row==='string'?{content:row}:row) : data.diary??[]};
  if (object(save.data.prompts)) save.data.prompts=Object.fromEntries(Object.entries(save.data.prompts).map(([key,val])=>
    [key,typeof val==='string'?{data:{name:key,description:val}}:val]));
  return save;
}

export function importJSON(store, body, config, tools) {
  let raw=body.save;
  if (typeof raw==='string') {
    const text=raw.trim().replace(/^\uFEFF/,'');
    try {raw=JSON.parse(text);}
    catch {
      if(!text.includes('\n'))throw Error('JSON 语法有误，请检查文件内容');
      raw={messages:text.split(/\r?\n/).filter(l=>l.trim()).map((line,i)=>{
        try{return JSON.parse(line);}catch{throw Error('聊天第 '+(i+1)+' 行 JSON 语法有误');}
      })};
    }
  }
  const filename=label(body.filename);
  const save=asSave(raw);
  if(save) {
    const existing=new Set(store.list('slot').map(s=>s.id));
    const slot=store.importSave(save,body.slotId,filename,{independent:!isPhoneGame(save.data.gameData)});
    return {id:slot.id,phoneSlot:phoneSlotNumber(slot),replaced:existing.has(slot.id)};
  }
  if(body.slotId)throw Error('只有原槽位的存档可以覆盖目标，请单独导入角色或聊天');
  const batch=Archive.messageList(raw);
  const row=batch?.[0] ?? raw;
  const message=object(row) && ['role','from','sender','author','type','角色','is_user','isUser'].some(k=>row[k]!=null)
    && ['mes','content','text','message','value','parts','内容'].some(k=>row[k]!=null);
  const archive=message || batch && batch.length!==1 ? Archive.parse(raw) : undefined;
  let card;
  if(archive){
    const source=raw?.data||raw;
    const embedded=source.card || source.character_card || (object(source.character)?source.character:null);
    card=embedded ? Card.parse(embedded,archive.character||filename) :
      Card.parse({name:archive.character||filename||'角色',description:'根据已有对话延续人物身份、关系和说话方式。'});
  }else {
    if(raw?.entries || raw?.data?.entries) throw Error('检测到世界书，请在「世界书」中导入');
    if(Array.isArray(raw?.prompts) || raw?.prompt_order) throw Error('检测到预设，请在「酒馆预设」中导入');
    card=Card.parse(raw,filename);
  }
  const {slot, session}=createTavernSlot(store,{data:card.data,spec:card.raw?.spec,archive},config,tools);
  return {id:slot.id,sessionId:session.id,phoneSlot:null,replaced:false,kind:archive?'chat':'card'};
}
