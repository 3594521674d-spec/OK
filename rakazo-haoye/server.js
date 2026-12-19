// 郝爷AI员工队 — 受 Rakazo (elie222/rakazo, Apache-2.0) 启发的轻量自研版，非其源码
const http=require('http'),fs=require('fs'),path=require('path');
const DB=path.join(__dirname,'data.json'); let db={msgs:[],tasks:[]};
try{db=JSON.parse(fs.readFileSync(DB))}catch{}
const save=()=>fs.writeFileSync(DB,JSON.stringify(db,null,2));
const MEMBERS=[
 {id:'boss',name:'管家',color:'#2dd4bf',role:'派活总管：拆任务、分给成员、验收，只认亲眼证据'},
 {id:'novel',name:'小说',color:'#f59e0b',role:'网文小说：玄幻西幻，按322道闸门，中间卡闸门不过重做'},
 {id:'manju',name:'漫剧',color:'#60a5fa',role:'漫剧分镜与资产提示词：3D建模不要真人，16:9'},
 {id:'shop',name:'电商',color:'#a78bfa',role:'抖店：选品算价每件赚3.5元，食品不碰，图一个一个给郝爷看'},
 {id:'football',name:'足球',color:'#34d399',role:'五大联赛胜平负，禁止看赔率，只报场数和买哪边'},
 {id:'distill',name:'蒸馏',color:'#f472b6',role:'仓颉蒸馏：全量不抽样，技能真嵌入'},
 {id:'guard',name:'保安',color:'#f87171',role:'专盯错误：假完成、假按钮、没证据直接打回'}];
const cfg=()=>({base:process.env.MODEL_BASE||'',key:process.env.MODEL_KEY||'',model:process.env.MODEL_NAME||''});
async function ask(m,text){
 const c=cfg(); if(!c.base) return `【${m.name}】收到：${text}\n模型口没配（设 MODEL_BASE / MODEL_KEY / MODEL_NAME 就能真干活）。`;
 const r=await fetch(c.base.replace(/\/$/,'')+'/chat/completions',{method:'POST',headers:{'Content-Type':'application/json',Authorization:'Bearer '+c.key},body:JSON.stringify({model:c.model,messages:[{role:'system',content:'你是郝爷AI员工队的'+m.name+'。'+m.role+'。只交结果，简短。'},{role:'user',content:text}]})});
 const j=await r.json(); return j.choices?.[0]?.message?.content||('模型报错: '+JSON.stringify(j).slice(0,300));}
http.createServer(async(req,res)=>{
 const send=(c,t='application/json')=>{res.writeHead(200,{'Content-Type':t});res.end(c)};
 if(req.url==='/api/members')return send(JSON.stringify(MEMBERS));
 if(req.url==='/api/state')return send(JSON.stringify({msgs:db.msgs.slice(-100),tasks:db.tasks,model:!!cfg().base}));
 if(req.url==='/api/chat'&&req.method==='POST'){let b='';req.on('data',d=>b+=d);req.on('end',async()=>{
   const {member,text}=JSON.parse(b||'{}'); const m=MEMBERS.find(x=>x.id===member)||MEMBERS[0];
   db.msgs.push({who:'郝爷',text,t:Date.now()}); const reply=await ask(m,text).catch(e=>'出错:'+e.message);
   db.msgs.push({who:m.name,text:reply,t:Date.now()}); save(); send(JSON.stringify({reply}));});return;}
 if(req.url==='/api/task'&&req.method==='POST'){let b='';req.on('data',d=>b+=d);req.on('end',()=>{
   const t=JSON.parse(b||'{}'); db.tasks.push({...t,id:Date.now(),done:false}); save(); send('{"ok":true}');});return;}
 send(fs.readFileSync(path.join(__dirname,'index.html')),'text/html;charset=utf-8');
}).listen(process.env.PORT||8790,()=>console.log('郝爷AI员工队 http://127.0.0.1:'+(process.env.PORT||8790)));
