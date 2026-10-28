
"use strict";
/* ================= 数据与存储 ================= */
const STORAGE_KEY='sheep_workbench_data';
const MAX_BACKUPS=10;
const DEFAULT_DATA={
  version:'1.0.0',
  settings:{userName:'小羊咩咩',activePage:'daily',theme:'light',lastSavedAt:'',demoCleared:false,
    aiEnabled:false,aiUrl:'',aiKey:'',aiModel:'',aiTestOk:false},
  dailyPlans:[],weeklySummaries:[],aiTips:[],books:[],readingNotes:[],quotes:[],newsItems:[],aiReads:[],backups:[]
};
let DB=JSON.parse(JSON.stringify(DEFAULT_DATA));
let saveTimer=null;
let page='daily';
let tipCat='all',tipQ='';
let newsCat='all';
let noteQ='';
let editingId=null;
let selDate=todayStr();            // 每日计划选中日期
let todoFilter='all',todoQ='',todoPri='all',todoCat='all';  // 待办事项筛选
let aiFail=false;                  // AI 接口运行时失败标记
let aiCfgDirty=false;              // AI 配置被修改后需重新测试

/* ---------- 工具 ---------- */
const $=s=>document.querySelector(s);
const $$=s=>document.querySelectorAll(s);
function uid(p){return p+'_'+Date.now()+'_'+Math.random().toString(36).slice(2,8)}
function nowISO(){return new Date().toISOString()}
function todayStr(){const d=new Date();return d.getFullYear()+'-'+String(d.getMonth()+1).padStart(2,'0')+'-'+String(d.getDate()).padStart(2,'0')}
function esc(s){if(s==null)return '';return String(s).replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;').replace(/"/g,'&quot;').replace(/'/g,'&#39;')}
function fmtDT(iso){if(!iso)return '';const d=new Date(iso);return d.getMonth()+1+'月'+d.getDate()+'日 '+String(d.getHours()).padStart(2,'0')+':'+String(d.getMinutes()).padStart(2,'0')}
function relTime(iso){const diff=Date.now()-new Date(iso).getTime();const m=Math.floor(diff/60000);if(m<1)return '刚刚';if(m<60)return m+' 分钟前';const h=Math.floor(m/60);if(h<24)return h+' 小时前';return Math.floor(h/24)+' 天前'}
function weekDates(){const d=new Date();const day=d.getDay()||7;const mon=new Date(d);mon.setDate(d.getDate()-day+1);const arr=[];for(let i=0;i<7;i++){const t=new Date(mon);t.setDate(mon.getDate()+i);arr.push(t.getFullYear()+'-'+String(t.getMonth()+1).padStart(2,'0')+'-'+String(t.getDate()).padStart(2,'0'))}return arr}
function weekKey(){return weekDates()[0]}

function toast(msg,type){
  const t=document.createElement('div');t.className='toast';
  t.style.background=type==='error'?'rgba(240,110,110,.95)':type==='success'?'rgba(70,190,140,.95)':'rgba(107,138,253,.95)';
  t.textContent=msg;document.body.appendChild(t);
  setTimeout(()=>{t.style.transition='all .3s';t.style.opacity='0';t.style.marginTop='-8px';setTimeout(()=>t.remove(),300)},2400);
}

/* ---------- 状态条 ---------- */
function setSaveTag(st){
  const el=$('#saveTag');el.className='save-tag '+st;
  el.textContent=st==='ok'?'已保存':st==='ing'?'正在保存……':'保存失败';
}

/* ---------- 读写 ---------- */
function loadData(){
  try{
    const raw=localStorage.getItem(STORAGE_KEY);
    if(!raw){initDemo();saveData();return}
    const p=JSON.parse(raw);
    if(!p||typeof p!=='object'||!p.version)throw new Error('bad');
    DB=Object.assign(JSON.parse(JSON.stringify(DEFAULT_DATA)),p);
    DB.settings=Object.assign({},DEFAULT_DATA.settings,p.settings||{});
    ['dailyPlans','weeklySummaries','aiTips','books','readingNotes','quotes','newsItems','aiReads','backups'].forEach(k=>{if(!Array.isArray(DB[k]))DB[k]=[]});
    DB.dailyPlans.forEach(normalizeTask);
  }catch(e){console.error(e);toast('数据读取异常，已保留原数据并加载默认结构','error');}
}
function saveData(){
  setSaveTag('ing');
  try{
    DB.settings.lastSavedAt=nowISO();
    localStorage.setItem(STORAGE_KEY,JSON.stringify(DB));
    setSaveTag('ok');
  }catch(e){console.error(e);setSaveTag('err');toast('保存失败：浏览器存储空间可能不足','error')}
}
function saveSoon(){setSaveTag('ing');clearTimeout(saveTimer);saveTimer=setTimeout(saveData,300)}
function touch(item){item.updatedAt=nowISO()}
/* ---------- 任务字段兼容：旧数据缺字段时补默认值，不删除、不报错 ---------- */
function normalizeTask(t){
  if(!t||typeof t!=='object')return;
  if(typeof t.title!=='string'||!t.title)t.title='未命名任务';
  if(typeof t.desc!=='string')t.desc='';
  if(t.priority!=='high'&&t.priority!=='mid'&&t.priority!=='low')t.priority='mid';
  if(typeof t.category!=='string'||!t.category)t.category='工作';
  if(typeof t.date!=='string')t.date='';
  if(typeof t.startTime!=='string')t.startTime='';
  if(typeof t.endTime!=='string')t.endTime='';
  if(typeof t.remind!=='string')t.remind='';
  t.done=!!t.done;
  if(!t.createdAt)t.createdAt=nowISO();
  if(!t.updatedAt)t.updatedAt=t.createdAt;
}

/* ---------- 备份 ---------- */
function makeBackup(reason){
  try{
    const snap={
      id:uid('backup'),createdAt:nowISO(),reason:reason||'手动备份',version:DB.version,
      counts:{dailyPlans:DB.dailyPlans.length,weeklySummaries:DB.weeklySummaries.length,aiTips:DB.aiTips.length,books:DB.books.length,readingNotes:DB.readingNotes.length,quotes:DB.quotes.length,newsItems:DB.newsItems.length},
      data:JSON.parse(JSON.stringify({...DB,backups:[]}))
    };
    DB.backups.unshift(snap);
    const normal=DB.backups.filter(b=>!b.important);
    while(normal.length>MAX_BACKUPS){const old=normal.pop();DB.backups=DB.backups.filter(b=>b.id!==old.id)}
    saveData();
    return snap;
  }catch(e){console.error(e);toast('备份失败','error');return null}
}
function downloadJSON(obj,name){
  try{
    const blob=new Blob([JSON.stringify(obj,null,2)],{type:'application/json'});
    const a=document.createElement('a');a.href=URL.createObjectURL(blob);a.download=name;
    document.body.appendChild(a);a.click();a.remove();URL.revokeObjectURL(a.href);
  }catch(e){toast('导出失败','error')}
}
function exportAll(){
  saveData();
  const d=new Date();
  const fn='小羊咩咩工作台备份_'+d.getFullYear()+'-'+String(d.getMonth()+1).padStart(2,'0')+'-'+String(d.getDate()).padStart(2,'0')+'_'+String(d.getHours()).padStart(2,'0')+String(d.getMinutes()).padStart(2,'0')+String(d.getSeconds()).padStart(2,'0')+'.json';
  downloadJSON({app:'小羊咩咩个人工作台',version:DB.version,exportedAt:nowISO(),data:DB},fn);
  toast('已导出 JSON 备份','success');
}

/* ---------- 演示数据 ---------- */
function initDemo(){
  const t=todayStr();
  DB.dailyPlans=[
    {id:uid('task'),title:'整理今天的采购清单',desc:'汇总各品类需求，核对库存后列出采购明细',priority:'high',category:'工作',date:t,startTime:'09:00',endTime:'10:00',remind:'',done:true,demo:true,createdAt:nowISO(),updatedAt:nowISO()},
    {id:uid('task'),title:'跟进供应商交期',desc:'确认 A 供应商下周交货时间，同步给仓库',priority:'high',category:'工作',date:t,startTime:'10:30',endTime:'11:30',remind:'',done:false,demo:true,createdAt:nowISO(),updatedAt:nowISO()},
    {id:uid('task'),title:'审核供应商报价',desc:'对比三家供应商报价，标记异常项',priority:'mid',category:'工作',date:t,startTime:'14:00',endTime:'15:30',remind:'',done:false,demo:true,createdAt:nowISO(),updatedAt:nowISO()},
    {id:uid('task'),title:'准备下午会议材料',desc:'打印会议纪要模板和上周数据',priority:'mid',category:'工作',date:t,startTime:'16:00',endTime:'16:30',remind:'',done:false,demo:true,createdAt:nowISO(),updatedAt:nowISO()},
    {id:uid('task'),title:'阅读《认知觉醒》20 分钟',desc:'',priority:'low',category:'学习',date:t,startTime:'20:00',endTime:'20:30',remind:'',done:true,demo:true,createdAt:nowISO(),updatedAt:nowISO()},
    {id:uid('task'),title:'睡前记录三件开心的小事',desc:'',priority:'low',category:'生活',date:t,startTime:'22:30',endTime:'22:45',remind:'',done:false,demo:true,createdAt:nowISO(),updatedAt:nowISO()}
  ];
  DB.aiTips=[
    {id:uid('tip'),title:'让 AI 整理会议纪要',category:'办公',desc:'把杂乱的会议记录变成结构化结论',prompt:'请把下面的会议内容整理成：\n1. 会议结论\n2. 待办事项\n3. 负责人\n4. 截止时间\n5. 尚未解决的问题',scene:'会议录音转写、讨论内容整理',tags:['会议','效率'],fav:true,demo:true,createdAt:nowISO(),updatedAt:nowISO()},
    {id:uid('tip'),title:'Prompt 优化技巧',category:'学习',desc:'一个好提示词包含五个要素',prompt:'让提问包含：角色、任务、背景、限制条件、输出格式。\n例如：你是一位资深采购顾问（角色），请帮我评估这份报价单（任务），我们是制造业中小企业（背景），重点关注交期和账期（限制），用表格输出对比结论（格式）。',scene:'任何提问前自检',tags:['prompt'],fav:true,demo:true,createdAt:nowISO(),updatedAt:nowISO()},
    {id:uid('tip'),title:'用 AI 拆解复杂任务',category:'办公',desc:'把大任务拆成可执行的小步骤',prompt:'请将这个大任务拆解为：阶段、步骤、负责人、截止时间和验收标准，并用表格输出。',scene:'项目启动、周计划制定',tags:['规划'],fav:false,demo:true,createdAt:nowISO(),updatedAt:nowISO()},
    {id:uid('tip'),title:'让 AI 帮你写周报',category:'写作',desc:'从流水账到结构化周报',prompt:'请根据以下工作内容，帮我写一份周报，包含：本周完成、数据亮点、问题与风险、下周计划，语气专业简洁。',scene:'每周五写周报',tags:['周报'],fav:false,demo:true,createdAt:nowISO(),updatedAt:nowISO()},
    {id:uid('tip'),title:'用 AI 快速整理笔记',category:'学习',desc:'一键总结要点，节省时间',prompt:'请把下面的笔记内容整理成：核心观点（3 条）、金句摘录、可行动建议，保留我的个人思考部分。',scene:'读书笔记、课程笔记整理',tags:['笔记'],fav:false,demo:true,createdAt:nowISO(),updatedAt:nowISO()}
  ];
  const bid=uid('book');
  DB.books=[
    {id:bid,title:'认知觉醒',author:'周岭',totalPages:300,readPages:204,status:'reading',startDate:'2026-07-06',planEnd:'2026-08-10',rating:0,demo:true,createdAt:nowISO(),updatedAt:nowISO()},
    {id:uid('book'),title:'原子习惯',author:'詹姆斯·克利尔',totalPages:280,readPages:280,status:'finished',startDate:'2026-05-11',planEnd:'2026-06-08',rating:5,demo:true,createdAt:nowISO(),updatedAt:nowISO()},
    {id:uid('book'),title:'深度工作',author:'卡尔·纽波特',totalPages:260,readPages:260,status:'finished',startDate:'2026-03-02',planEnd:'2026-04-01',rating:4,demo:true,createdAt:nowISO(),updatedAt:nowISO()}
  ];
  DB.readingNotes=[
    {id:uid('note'),bookId:bid,title:'大脑的三重结构',chapter:'第一章',content:'我们的大脑由本能脑、情绪脑和理智脑组成。理智脑虽然高级，但力量最弱小。',thought:'所以靠意志力硬扛很难持久，要用环境设计来代替自控。',tags:['认知'],demo:true,createdAt:nowISO(),updatedAt:nowISO()},
    {id:uid('note'),bookId:bid,title:'舒适区边缘',chapter:'第三章',content:'最佳的学习区域在舒适区边缘——拉伸区，既不太难也不太简单。',thought:'每天阅读 20 分钟就是在拉伸区，不贪多。',tags:['学习方法'],demo:true,createdAt:nowISO(),updatedAt:nowISO()}
  ];
  DB.quotes=[
    {id:uid('quote'),bookId:bid,text:'焦虑的根源：想同时做很多事，又想立即看到效果。',chapter:'第一章',page:15,feeling:'说中了我。采购工作也是，一件件来。',demo:true,createdAt:nowISO(),updatedAt:nowISO()},
    {id:uid('quote'),bookId:bid,text:'耐心不是毅力带来的结果，而是具有长远目光的结果。',chapter:'第二章',page:32,feeling:'',demo:true,createdAt:nowISO(),updatedAt:nowISO()}
  ];
  const h=3600000;
  DB.newsItems=[
    {id:uid('news'),title:'国常会部署进一步优化营商环境举措',summary:'会议指出要持续降低制度性交易成本，支持中小企业稳定发展，激发市场活力。',category:'财经',source:'综合整理',time:new Date(Date.now()-2*h).toISOString(),fav:false,demo:true,createdAt:nowISO(),updatedAt:nowISO()},
    {id:uid('news'),title:'新一代大模型发布，推理成本再降 40%',summary:'多家厂商发布新一代大模型，长文本与工具调用能力增强，企业级应用成本持续下降。',category:'AI',source:'综合整理',time:new Date(Date.now()-4*h).toISOString(),fav:true,demo:true,createdAt:nowISO(),updatedAt:nowISO()},
    {id:uid('news'),title:'全球供应链指数连续三月回升',summary:'最新数据显示全球供应链压力指数连续三个月回升，制造业补库存周期或已开启。',category:'供应链',source:'综合整理',time:new Date(Date.now()-6*h).toISOString(),fav:false,demo:true,createdAt:nowISO(),updatedAt:nowISO()},
    {id:uid('news'),title:'智能制造试点工厂扩围至 500 家',summary:'工信部公布新一批智能制造试点示范名单，覆盖汽车、电子、装备等多个行业。',category:'制造业',source:'综合整理',time:new Date(Date.now()-9*h).toISOString(),fav:false,demo:true,createdAt:nowISO(),updatedAt:nowISO()},
    {id:uid('news'),title:'国际航运价格小幅回落',summary:'主要航线运价指数本周小幅回落，分析认为与淡季需求和运力恢复有关。',category:'国际',source:'综合整理',time:new Date(Date.now()-12*h).toISOString(),fav:false,demo:true,createdAt:nowISO(),updatedAt:nowISO()}
  ];
}
function clearDemoData(){
  ['dailyPlans','aiTips','books','readingNotes','quotes','newsItems'].forEach(k=>{DB[k]=DB[k].filter(x=>!x.demo)});
  DB.settings.demoCleared=true;saveData();renderPage();toast('示例数据已清除','success');
}

/* ================= 弹窗 ================= */
let mConfirm=null;
function openModal(title,bodyHTML,footHTML){
  $('#mTitle').textContent=title;$('#mBody').innerHTML=bodyHTML;$('#mFoot').innerHTML=footHTML||'';
  $('#mask').classList.remove('hidden');
}
function closeModal(){$('#mask').classList.add('hidden');mConfirm=null;editingId=null}
function confirmDialog(title,msg,okText,danger,onOk){
  mConfirm=onOk;
  openModal(title,
    '<p style="font-size:.88rem;color:var(--text2);line-height:1.7">'+msg+'</p>',
    '<button class="btn btn-s" id="mCancel">取消</button><button class="btn '+(danger?'btn-d':'btn-p')+'" id="mOk">'+okText+'</button>');
  $('#mCancel').onclick=closeModal;
  $('#mOk').onclick=()=>{const f=mConfirm;closeModal();if(f)f()};
}

/* ================= 「•••」更多菜单 ================= */
let ctxMenu=null;
function closeMenu(){if(ctxMenu){ctxMenu.remove();ctxMenu=null}}
function docCloseMenu(e){
  if(ctxMenu&&!ctxMenu.contains(e.target)){closeMenu()}
  else if(ctxMenu){setTimeout(()=>document.addEventListener('click',docCloseMenu,{once:true}),0)}
}
function openMenu(items,anchor){
  closeMenu();
  const m=document.createElement('div');m.className='ctx-menu glass';
  m.innerHTML=items.map((it,i)=>'<button class="ctx-it'+(it.danger?' danger':'')+'" data-i="'+i+'">'+it.label+'</button>').join('');
  document.body.appendChild(m);ctxMenu=m;
  if(window.innerWidth>860){
    const r=anchor.getBoundingClientRect();
    const mw=m.offsetWidth,mh=m.offsetHeight;
    let left=Math.max(10,Math.min(r.right-mw,window.innerWidth-mw-10));
    let top=r.bottom+6;
    if(top+mh>window.innerHeight-10)top=Math.max(10,r.top-mh-6);
    m.style.left=left+'px';m.style.top=top+'px';
  }
  m.querySelectorAll('.ctx-it').forEach(b=>b.onclick=e=>{e.stopPropagation();closeMenu();items[+b.dataset.i].onClick()});
  setTimeout(()=>{
    document.addEventListener('click',docCloseMenu,{once:true});
    window.addEventListener('resize',closeMenu,{once:true});
  },0);
}

/* ================= 导航 ================= */
const PAGES={daily:'每日计划',todo:'待办事项',weekly:'本周总结',tips:'AI 技巧库',books:'读书会',news:'时事热点'};
function go(p){
  page=p;DB.settings.activePage=p;saveSoon();
  $$('.nav-item').forEach(n=>n.classList.toggle('active',n.dataset.page===p));
  $('#sidebar').classList.remove('open');$('#sideMask').classList.remove('open');
  renderPage();
}
function renderPage(){
  DB.dailyPlans.forEach(normalizeTask);
  const main=$('#main');
  if(page==='daily')main.innerHTML=vDaily();
  else if(page==='todo')main.innerHTML=vTodo();
  else if(page==='weekly')main.innerHTML=vWeekly();
  else if(page==='tips')main.innerHTML=vTips();
  else if(page==='books')main.innerHTML=vBooks();
  else if(page==='news')main.innerHTML=vNews();
  bindPage();
  if(page==='weekly')requestAnimationFrame(drawChart);
  if(page==='daily')requestAnimationFrame(drawRing);
  renderQuick();
  const ap=$('#afPage');if(ap)ap.textContent='当前栏目：'+PAGES[page];
}
/* ================= 共享任务行 ================= */
function taskRowHTML(t,opts){
  opts=opts||{};
  const pMap={high:'高',mid:'中',low:'低'};
  return `
  <div class="task ${t.done?'done':''}" data-id="${t.id}">
    <div class="chk" data-act="toggle"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="3" stroke-linecap="round" stroke-linejoin="round"><polyline points="20 6 9 17 4 12"/></svg></div>
    <div class="t-body">
      <div class="t-title">${esc(t.title)}</div>
      ${t.desc?'<div class="t-desc">'+esc(t.desc)+'</div>':''}
      <div class="t-meta">
        <span class="tag tag-${t.priority==='high'?'hi':t.priority==='mid'?'mi':'lo'}">${pMap[t.priority]}优先级</span>
        <span class="tag tag-cat">${esc(t.category)}</span>
        ${opts.showDate?'<span class="tag '+(opts.overdue?'tag-hi':'tag-time')+'">'+fmtDateShort(t.date)+'</span>':''}
        ${t.startTime?'<span class="tag tag-time">'+esc(t.startTime)+(t.endTime?' - '+esc(t.endTime):'')+'</span>':''}
        ${t.remind?'<span class="tag tag-time">⏰ '+esc(t.remind)+'</span>':''}
      </div>
    </div>
    <div class="t-acts">
      <button class="icon-btn" data-act="menu" title="更多"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><circle cx="5" cy="12" r="1.7" fill="currentColor" stroke="none"/><circle cx="12" cy="12" r="1.7" fill="currentColor" stroke="none"/><circle cx="19" cy="12" r="1.7" fill="currentColor" stroke="none"/></svg></button>
    </div>
  </div>`;
}
/* ================= 每日计划 ================= */
function todayTasks(){return DB.dailyPlans.filter(t=>t.date===todayStr())}
function selTasks(){return DB.dailyPlans.filter(t=>t.date===selDate)}
function fmtDateCN(ds){const p=ds.split('-');return p[0]+'年'+Number(p[1])+'月'+Number(p[2])+'日'}
function fmtDateShort(ds){if(!ds)return '无日期';const p=ds.split('-');return Number(p[1])+'月'+Number(p[2])+'日'}
function addDays(ds,n){const d=new Date(ds+'T00:00:00');d.setDate(d.getDate()+n);return d.getFullYear()+'-'+String(d.getMonth()+1).padStart(2,'0')+'-'+String(d.getDate()).padStart(2,'0')}
function dateTag(ds){const t=todayStr();if(ds===t)return '今天';if(ds===addDays(t,-1))return '昨天';if(ds===addDays(t,1))return '明天';if(ds<t)return '过去';return '未来'}
/* ---------- 专注时长：按任务实际起止时间计算，无时间字段不计入 ---------- */
function taskFocusMin(t){
  if(!t||!t.startTime||!t.endTime)return 0;
  const a=/^(\d{1,2}):(\d{2})$/.exec(t.startTime),b=/^(\d{1,2}):(\d{2})$/.exec(t.endTime);
  if(!a||!b)return 0;
  const s=(+a[1])*60+(+a[2]);
  let e=(+b[1])*60+(+b[2]);
  if(e===s)return 0;
  if(e<s)e+=1440;              // 跨午夜：结束时间加一天
  const d=e-s;
  return (d>0&&d<=720)?d:0;    // 单条超过 12 小时视为异常记录，不计入，避免负数与虚高
}
function focusHoursOf(list){
  let m=0,ok=false;
  list.forEach(t=>{if(!t.done)return;const v=taskFocusMin(t);if(v>0){m+=v;ok=true}});
  return ok?(m/60):null;
}
function doneCount(list){return list.filter(t=>t.done).length}
function streakDays(){
  let s=0;const d=new Date();
  for(let i=0;i<60;i++){
    const key=d.getFullYear()+'-'+String(d.getMonth()+1).padStart(2,'0')+'-'+String(d.getDate()).padStart(2,'0');
    const list=DB.dailyPlans.filter(t=>t.date===key);
    if(list.length&&list.every(t=>t.done)){s++;d.setDate(d.getDate()-1)}else if(i===0){d.setDate(d.getDate()-1)}else break;
  }
  return s;
}
function vDaily(){
  const list=selTasks();
  const done=doneCount(list),total=list.length;
  const rate=total?Math.round(done/total*100):0;
  const streak=streakDays();
  const order={high:0,mid:1,low:2};
  const sorted=[...list].sort((a,b)=>order[a.priority]-order[b.priority]||((a.startTime||'99')>(b.startTime||'99')?1:-1));
  const timed=list.filter(t=>t.startTime).sort((a,b)=>a.startTime>b.startTime?1:-1);
  const rv=DB.weeklySummaries.find(s=>s.type==='dailyReview'&&s.date===selDate)||{};
  const rvHas=rv.how||rv.result||rv.tomorrow;
  const tag=dateTag(selDate);
  return `
  <div class="page">
    <div class="p-title">每日计划</div>
    <div class="p-sub">规划每一天，把重要的事情一件件完成</div>

    <div class="glass glass-2" style="padding:12px 16px;margin-bottom:16px">
      <div class="date-bar">
        <button class="date-nav" id="dPrev" title="上一天">‹</button>
        <div class="date-cur">${fmtDateCN(selDate)}</div>
        <button class="date-nav" id="dNext" title="下一天">›</button>
        <button class="btn btn-s btn-sm" id="dToday">回到今天</button>
        <input type="date" class="f-input date-pick" id="dPick" value="${selDate}" title="选择日期">
        <span class="tag tag-cat">${tag}</span>
      </div>
    </div>

    <div class="glass glass-1 lift" style="padding:20px 22px;margin-bottom:18px">
      <div class="ring-wrap">
        <canvas id="ring" width="92" height="92" style="flex-shrink:0"></canvas>
        <div style="flex:1;min-width:200px">
          <div style="display:flex;justify-content:space-between;font-size:.86rem;color:var(--text2);font-weight:600;margin-bottom:.45rem"><span>${tag}完成率 · ${selDate}</span><span style="color:var(--blue);font-size:1rem">${rate}%</span></div>
          <div class="prog"><div class="prog-f" style="width:${rate}%"></div></div>
          <div style="font-size:.8rem;color:var(--text3);margin-top:.5rem">${total?(done===total?'这一天的任务全部完成啦，给自己一朵小红花 🌸':'已完成 '+done+' / '+total+' 项，剩下的慢慢来'):'这一天还没有任务，从下方添加第一件小事吧'}</div>
        </div>
        <div class="ring-stats">
          <div class="ring-stat"><div class="rs-v" style="color:#5a9a48">${done}</div><div class="rs-l">已完成</div></div>
          <div class="ring-stat"><div class="rs-v" style="color:#c58a3f">${total-done}</div><div class="rs-l">未完成</div></div>
          <div class="ring-stat"><div class="rs-v" style="color:var(--blue)">${streak}</div><div class="rs-l">连续完成 · 天</div></div>
        </div>
      </div>
    </div>

    <div class="daily-grid" style="margin-bottom:18px">
      <div class="glass glass-1 lift" style="padding:18px 20px">
        <div class="sec-t"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><line x1="12" y1="5" x2="12" y2="19"/><line x1="5" y1="12" x2="19" y2="12"/></svg>${tag}待办清单 <span class="sub">${total} 项</span></div>
        <div id="taskList" class="task-list">
        ${sorted.length?sorted.map(t=>taskRowHTML(t)).join(''):'<div class="empty"><img class="empty-icon" src="about:blank" alt=""><div class="empty-t">这一天还没有任务</div><div class="empty-d">用下方输入框快速添加，或点「详细添加」设置时间和提醒</div></div>'}
        </div>
        <div style="display:flex;gap:.5rem;margin-top:.7rem">
          <input class="f-input" id="quickTask" placeholder="快速添加${tag}的待办……">
          <button class="btn btn-p" id="quickAdd" style="flex-shrink:0" title="快速添加"><svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round"><line x1="12" y1="5" x2="12" y2="19"/><line x1="5" y1="12" x2="19" y2="12"/></svg></button>
          <button class="btn btn-s" id="fullAdd" style="flex-shrink:0">详细添加</button>
        </div>
      </div>

      <div class="glass glass-2" style="padding:18px 20px">
        <div class="sec-t"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><circle cx="12" cy="12" r="10"/><polyline points="12 6 12 12 16 14"/></svg>${tag}时间安排</div>
        ${timed.length?'<div class="tl">'+timed.map(t=>`
          <div class="tl-item">
            <div class="tl-time">${esc(t.startTime)}</div>
            <div class="tl-dot"></div>
            <div class="tl-body">${esc(t.title)}${t.endTime?' <span style="color:var(--muted);font-size:.74rem">至 '+esc(t.endTime)+'</span>':''}</div>
          </div>`).join('')+'</div>':'<div class="empty" style="padding:1.4rem"><div class="empty-d">给任务设置开始时间后，会自动生成时间轴</div></div>'}
      </div>
    </div>

    <div class="glass glass-2" style="padding:16px 20px">
      <div class="rv-head" id="rvHead">
        <div class="sec-t" style="margin:0"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M11 4H4a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h14a2 2 0 0 0 2-2v-7"/><path d="M18.5 2.5a2.121 2.121 0 0 1 3 3L12 15l-4 1 1-4 9.5-9.5z"/></svg>${tag}小结 <span class="sub">${rvHas?'已填写，点击查看':'点击展开，花两分钟复盘这一天'}</span></div>
        <svg class="chev" width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><path d="m6 9 6 6 6-6"/></svg>
      </div>
      <div id="rvBody" class="hidden" style="margin-top:1rem">
        <div class="f-row"><label class="f-label">这一天完成得怎么样？</label><textarea class="f-ta" id="rv1" placeholder="简单记录这一天的感受……">${esc(rv.how||'')}</textarea></div>
        <div class="f-row"><label class="f-label">这一天最重要的成果是什么？</label><textarea class="f-ta" id="rv2" placeholder="记录关键成果……">${esc(rv.result||'')}</textarea></div>
        <div class="f-row"><label class="f-label">有什么事情需要之后继续处理？</label><textarea class="f-ta" id="rv3" placeholder="留给之后的待办……">${esc(rv.tomorrow||'')}</textarea></div>
        <button class="btn btn-p" id="rvSave">保存小结</button>
      </div>
    </div>
  </div>`;
}
function drawRing(){
  const c=$('#ring');if(!c)return;const ctx=c.getContext('2d');
  const list=selTasks();const rate=list.length?doneCount(list)/list.length:0;
  const cx=46,cy=46,r=37;
  ctx.clearRect(0,0,92,92);
  ctx.lineWidth=10;ctx.lineCap='round';
  ctx.strokeStyle='rgba(220,228,242,.7)';ctx.beginPath();ctx.arc(cx,cy,r,0,Math.PI*2);ctx.stroke();
  const g=ctx.createLinearGradient(0,0,92,92);g.addColorStop(0,'#a9c8ef');g.addColorStop(1,'#c8b7ef');
  ctx.strokeStyle=g;ctx.beginPath();ctx.arc(cx,cy,r,-Math.PI/2,-Math.PI/2+Math.PI*2*rate);ctx.stroke();
  ctx.fillStyle='#27364f';ctx.font='bold 18px sans-serif';ctx.textAlign='center';ctx.textBaseline='middle';
  ctx.fillText(Math.round(rate*100)+'%',cx,cy+1);
}
function taskForm(t){
  t=t||{};
  const hasDate=!!t.date;
  return `
  <div class="f-row"><label class="f-label">任务名称 *</label><input class="f-input" id="tfTitle" value="${esc(t.title||'')}" placeholder="要做什么？"></div>
  <div class="f-row"><label class="f-label">任务说明</label><textarea class="f-ta" id="tfDesc" placeholder="补充一点细节……">${esc(t.desc||'')}</textarea></div>
  <div class="f-2">
    <div class="f-row"><label class="f-label">优先级</label><select class="f-sel" id="tfPri">
      <option value="high" ${t.priority==='high'?'selected':''}>高</option><option value="mid" ${!t.priority||t.priority==='mid'?'selected':''}>中</option><option value="low" ${t.priority==='low'?'selected':''}>低</option></select></div>
    <div class="f-row"><label class="f-label">分类</label><select class="f-sel" id="tfCat">
      ${['工作','学习','生活','健康','其他'].map(c=>'<option '+(t.category===c?'selected':'')+'>'+c+'</option>').join('')}</select></div>
  </div>
  <div class="f-2">
    <div class="f-row"><label class="f-label">日期</label><input type="date" class="f-input" id="tfDate" value="${esc(t.date||'')}" ${hasDate?'':'disabled'}></div>
    <div class="f-row"><label class="f-label">&nbsp;</label><label style="display:flex;align-items:center;gap:.4rem;font-size:.82rem;color:var(--text2);cursor:pointer;min-height:38px"><input type="checkbox" id="tfNoDate" ${hasDate?'':'checked'} style="width:14px;height:14px;accent-color:var(--blue)"> 无日期（放入收集箱）</label></div>
  </div>
  <div class="f-2">
    <div class="f-row"><label class="f-label">开始时间</label><input type="time" class="f-input" id="tfStart" value="${esc(t.startTime||'')}"></div>
    <div class="f-row"><label class="f-label">结束时间</label><input type="time" class="f-input" id="tfEnd" value="${esc(t.endTime||'')}"></div>
  </div>
  <div class="f-row"><label class="f-label">提醒时间</label><input type="time" class="f-input" id="tfRemind" value="${esc(t.remind||'')}"></div>`;
}
function openTaskModal(id,presetDate){
  editingId=id||null;
  const t=id?DB.dailyPlans.find(x=>x.id===id):null;
  const init=t||{date:presetDate!==undefined?presetDate:selDate};
  openModal(id?'编辑待办':'新增待办',taskForm(init),
    '<button class="btn btn-s" id="mCancel">取消</button><button class="btn btn-p" id="mOk">'+(id?'保存':'添加')+'</button>');
  const nd=$('#tfNoDate'),dp=$('#tfDate');
  nd.onchange=()=>{dp.disabled=nd.checked;if(!nd.checked&&!dp.value)dp.value=todayStr()};
  $('#mCancel').onclick=closeModal;
  $('#mOk').onclick=()=>{
    const title=$('#tfTitle').value.trim();
    if(!title){toast('请填写任务名称','error');return}
    const data={title,desc:$('#tfDesc').value.trim(),priority:$('#tfPri').value,category:$('#tfCat').value,
      date:nd.checked?'':(dp.value||''),startTime:$('#tfStart').value,endTime:$('#tfEnd').value,remind:$('#tfRemind').value};
    if(editingId){Object.assign(t,data);touch(t)}
    else DB.dailyPlans.push({id:uid('task'),done:false,...data,createdAt:nowISO(),updatedAt:nowISO()});
    saveData();closeModal();renderPage();toast(editingId?'已保存':'已添加','success');
  };
}

/* ================= 待办事项 ================= */
const TODO_FILTERS=[['inbox','收集箱'],['today','今天'],['tomorrow','明天'],['next7','未来 7 天'],['all','全部待办'],['overdue','已逾期'],['done','已完成']];
function todoGroups(){
  const t=todayStr(),tm=addDays(t,1),w7=addDays(t,7);
  const p=DB.dailyPlans;
  return {
    inbox:p.filter(x=>!x.done&&!x.date),
    today:p.filter(x=>!x.done&&x.date===t),
    tomorrow:p.filter(x=>!x.done&&x.date===tm),
    next7:p.filter(x=>!x.done&&x.date>t&&x.date<=w7),
    all:p.filter(x=>!x.done),
    overdue:p.filter(x=>!x.done&&x.date&&x.date<t),
    done:p.filter(x=>x.done)
  };
}
function vTodo(){
  const g=todoGroups();
  let list=[...(g[todoFilter]||g.all)];
  const order={high:0,mid:1,low:2};
  list.sort((a,b)=>((a.date||'9999')<(b.date||'9999')?-1:(a.date||'9999')>(b.date||'9999')?1:0)||(order[a.priority]-order[b.priority])||((a.startTime||'99')>(b.startTime||'99')?1:-1));
  if(todoQ)list=list.filter(x=>(x.title+x.desc).toLowerCase().includes(todoQ));
  if(todoPri!=='all')list=list.filter(x=>x.priority===todoPri);
  if(todoCat!=='all')list=list.filter(x=>x.category===todoCat);
  const t=todayStr();
  const fname=(TODO_FILTERS.find(f=>f[0]===todoFilter)||['','全部待办'])[1];
  return `
  <div class="page">
    <div class="p-title">待办事项</div>
    <div class="p-sub">统一管理未来、逾期和未安排日期的事项</div>
    <div class="glass glass-2" style="padding:14px 18px;margin-bottom:16px">
      <div style="display:flex;gap:.6rem;margin-bottom:.75rem;flex-wrap:wrap">
        <input class="f-input" id="todoQ" placeholder="搜索待办……" value="${esc(todoQ)}" style="flex:1;min-width:180px">
        <button class="btn btn-p btn-sm" id="todoAdd" style="flex-shrink:0">+ 新增待办</button>
      </div>
      <div class="chips" style="margin-bottom:.55rem">${TODO_FILTERS.map(([k,n])=>'<button class="chip '+(todoFilter===k?'on':'')+'" data-f="'+k+'">'+n+' <span style="opacity:.65">'+g[k].length+'</span></button>').join('')}</div>
      <div class="chips">
        ${[['all','全部优先级'],['high','高优先级'],['mid','中优先级'],['low','低优先级']].map(([k,n])=>'<button class="chip '+(todoPri===k?'on':'')+'" data-p="'+k+'" style="font-size:.76rem;padding:.28rem .7rem">'+n+'</button>').join('')}
        <span style="width:6px"></span>
        ${['all','工作','学习','生活','健康','其他'].map(c=>'<button class="chip '+(todoCat===c?'on':'')+'" data-c="'+c+'" style="font-size:.76rem;padding:.28rem .7rem">'+(c==='all'?'全部分类':c)+'</button>').join('')}
      </div>
    </div>
    <div class="glass glass-1 lift" style="padding:16px 20px">
      <div class="sec-t"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><polyline points="22 12 16 12 14 15 10 15 8 12 2 12"/><path d="M5.45 5.11 2 12v6a2 2 0 0 0 2 2h16a2 2 0 0 0 2-2v-6l-3.45-6.89A2 2 0 0 0 16.76 4H7.24a2 2 0 0 0-1.79 1.11z"/></svg>${fname} <span class="sub">${list.length} 项</span></div>
      <div class="task-list" id="todoList" style="max-height:560px">
      ${list.length?list.map(x=>taskRowHTML(x,{showDate:true,overdue:!!(x.date&&x.date<t&&!x.done)})).join(''):'<div class="empty"><img class="empty-icon" src="about:blank" alt=""><div class="empty-t">这里空空如也</div><div class="empty-d">当前筛选下没有待办，换个筛选或新增一条吧</div></div>'}
      </div>
    </div>
  </div>`;
}
/* ---------- 任务通用操作 ---------- */
function moveTask(t,d,msg){t.date=d;touch(t);saveData();renderPage();toast(msg,'success')}
function openDateModal(t){
  openModal('设置日期',
    '<div class="f-row"><label class="f-label">选择日期</label><input type="date" class="f-input" id="dfDate" value="'+esc(t.date||'')+'"></div>',
    '<button class="btn btn-s" id="mInbox">移入收集箱</button><button class="btn btn-s" id="mCancel">取消</button><button class="btn btn-p" id="mOk">保存</button>');
  $('#mInbox').onclick=()=>{t.date='';touch(t);saveData();closeModal();renderPage();toast('已移入收集箱','success')};
  $('#mCancel').onclick=closeModal;
  $('#mOk').onclick=()=>{t.date=$('#dfDate').value||'';touch(t);saveData();closeModal();renderPage();toast('日期已更新','success')};
}
function todoMenu(t){
  return [
    {label:t.done?'标记为未完成':'标记完成',onClick:()=>{t.done=!t.done;touch(t);saveSoon();renderPage()}},
    {label:'移到今天',onClick:()=>moveTask(t,todayStr(),'已移到今天')},
    {label:'移到明天',onClick:()=>moveTask(t,addDays(todayStr(),1),'已移到明天')},
    {label:'设置日期…',onClick:()=>openDateModal(t)},
    {label:'编辑…',onClick:()=>openTaskModal(t.id)},
    {label:'删除',danger:true,onClick:()=>confirmDialog('删除待办','确定删除「'+esc(t.title)+'」吗？此操作不可撤销。','删除',true,()=>{DB.dailyPlans=DB.dailyPlans.filter(x=>x.id!==t.id);saveData();renderPage();toast('已删除','success')})}
  ];
}

/* ================= 本周总结 ================= */
function weekTasks(){const wk=weekDates();return DB.dailyPlans.filter(t=>wk.includes(t.date))}
function weekReview(){
  const k=weekKey();let s=DB.weeklySummaries.find(x=>x.type==='weekReview'&&x.weekStart===k);
  if(!s){s={id:uid('ws'),type:'weekReview',weekStart:k,createdAt:nowISO(),updatedAt:nowISO()};DB.weeklySummaries.push(s)}
  return s;
}
function vWeekly(){
  const wk=weekDates();const list=weekTasks();
  const done=doneCount(list),total=list.length;
  const rate=total?Math.round(done/total*100):0;
  const prevWk=(()=>{const d=new Date(wk[0]);d.setDate(d.getDate()-7);const arr=[];for(let i=0;i<7;i++){const t=new Date(d);t.setDate(d.getDate()+i);arr.push(t.getFullYear()+'-'+String(t.getMonth()+1).padStart(2,'0')+'-'+String(t.getDate()).padStart(2,'0'))}return arr})();
  const prev=DB.dailyPlans.filter(t=>prevWk.includes(t.date));
  const prevDone=doneCount(prev),prevRate=prev.length?Math.round(prevDone/prev.length*100):0;
  const diff=rate-prevRate;
  const focusH=focusHoursOf(list);
  const prevFocus=focusHoursOf(prev);
  const fDiff=(focusH!==null&&prevFocus)?Math.round((focusH-prevFocus)/prevFocus*100):null;
  const streak=streakDays();
  const undone=list.filter(t=>!t.done);
  const doneList=list.filter(t=>t.done).sort((a,b)=>a.date>b.date?1:-1);
  const rv=weekReview();
  const pMap={high:'高',mid:'中',low:'低'};
  return `
  <div class="page">
    <div class="p-title">本周总结</div>
    <div class="p-sub">回顾这一周的完成情况和成长（${wk[0]} ~ ${wk[6]}）</div>
    <div class="stats" style="grid-template-columns:repeat(4,1fr)">
      <div class="glass glass-2 stat"><div class="stat-l">完成任务</div><div class="stat-v">${done} <span style="font-size:1rem;color:var(--text3)">/ ${total}</span></div><div class="stat-t ${diff>=0?'up':'down'}">${diff>=0?'↑':'↓'} ${Math.abs(diff)}% 较上周</div></div>
      <div class="glass glass-2 stat"><div class="stat-l">专注时长</div><div class="stat-v">${focusH===null?'<span style="font-size:1.02rem;color:var(--text3)">暂无有效时间记录</span>':focusH.toFixed(1)+' <span style="font-size:1rem;color:var(--text3)">h</span>'}</div><div class="stat-t ${fDiff===null?'flat':(fDiff>=0?'up':'down')}">${fDiff===null?'按任务起止时间统计':(fDiff>=0?'↑':'↓')+' '+Math.abs(fDiff)+'% 较上周'}</div></div>
      <div class="glass glass-2 stat"><div class="stat-l">计划完成率</div><div class="stat-v">${rate}<span style="font-size:1rem;color:var(--text3)">%</span></div><div class="stat-t flat">上周 ${prevRate}%</div></div>
      <div class="glass glass-2 stat"><div class="stat-l">连续打卡</div><div class="stat-v">${streak} <span style="font-size:1rem;color:var(--text3)">天</span></div><div class="stat-t up">${streak?'保持中':'从今天开始'}</div></div>
    </div>

    <div class="tabs" id="weekTabs">
      <button class="tab-btn on" data-tab="trend">数据趋势</button>
      <button class="tab-btn" data-tab="achieve">本周成果</button>
      <button class="tab-btn" data-tab="improve">问题与改进</button>
      <button class="tab-btn" data-tab="ai">AI 总结 · 下周计划</button>
    </div>

    <div class="tab-pane" data-pane="trend">
      <div class="glass glass-1 lift" style="padding:20px 22px;margin-bottom:18px;position:relative;overflow:hidden">
        <div class="sec-t"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><polyline points="22 12 18 12 15 21 9 3 6 12 2 12"/></svg>本周任务完成趋势 <span class="sub">柱高为任务总数，深色为已完成</span></div>
        <canvas id="chart" style="width:100%;height:230px"></canvas>
      </div>
      <div style="display:grid;grid-template-columns:1fr 1fr;gap:16px" class="resp-2col">
        <div class="glass glass-2" style="padding:18px 20px">
          <div class="sec-t"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M22 11.08V12a10 10 0 1 1-5.93-9.14"/><polyline points="22 4 12 14.01 9 11.01"/></svg>本周完成事项</div>
          ${doneList.length?'<div class="wlist">'+doneList.map(t=>`
            <div class="wrow done">
              <span class="wi" style="color:#5a9a48"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round"><polyline points="20 6 9 17 4 12"/></svg></span>
              <span class="wc"><span class="wt">${esc(t.title)}</span><span class="wm">${esc(t.category)} · ${fmtDateShort(t.date)} · ${pMap[t.priority]}优先级</span></span>
            </div>`).join('')+'</div>':'<div class="empty" style="padding:1.2rem"><div class="empty-d">本周还没有完成的任务记录</div></div>'}
        </div>
        <div class="glass glass-2" style="padding:18px 20px">
          <div class="sec-t"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><circle cx="12" cy="12" r="10"/><line x1="12" y1="8" x2="12" y2="12"/><line x1="12" y1="16" x2="12.01" y2="16"/></svg>本周未完成事项</div>
          ${undone.length?'<div class="wlist">'+undone.map(t=>`
            <div class="wrow">
              <span class="wi" style="color:#c58a3f"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><circle cx="12" cy="12" r="8.5"/></svg></span>
              <span class="wc"><span class="wt">${esc(t.title)}</span><span class="wm">${esc(t.category)} · ${fmtDateShort(t.date)}</span></span>
              <button class="wact" data-act="postpone" data-id="${t.id}">移到明天</button>
            </div>`).join('')+'</div>':'<div class="empty" style="padding:1.2rem"><div class="empty-d">本周任务全部完成，太棒了 🎉</div></div>'}
        </div>
      </div>
    </div>

    <div class="tab-pane hidden" data-pane="achieve">
      <div class="glass glass-2" style="padding:20px 22px">
        <div class="sec-t"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><polygon points="12 2 15.09 8.26 22 9.27 17 14.14 18.18 21.02 12 17.77 5.82 21.02 7 14.14 2 9.27 8.91 8.26 12 2"/></svg>本周成果</div>
        <div class="f-2">
          <div class="f-row"><label class="f-label">本周最重要的成果</label><textarea class="f-ta" id="wa1">${esc(rv.a1||'')}</textarea></div>
          <div class="f-row"><label class="f-label">本周解决的问题</label><textarea class="f-ta" id="wa2">${esc(rv.a2||'')}</textarea></div>
        </div>
        <div class="f-2">
          <div class="f-row"><label class="f-label">本周学到的新内容</label><textarea class="f-ta" id="wa3">${esc(rv.a3||'')}</textarea></div>
          <div class="f-row"><label class="f-label">值得保留的工作方法</label><textarea class="f-ta" id="wa4">${esc(rv.a4||'')}</textarea></div>
        </div>
        <button class="btn btn-p" id="waSave">保存成果</button>
      </div>
    </div>

    <div class="tab-pane hidden" data-pane="improve">
      <div class="glass glass-2" style="padding:20px 22px">
        <div class="sec-t"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M12 20h9"/><path d="M16.5 3.5a2.121 2.121 0 0 1 3 3L7 19l-4 1 1-4L16.5 3.5z"/></svg>本周问题与改进</div>
        <div class="f-2">
          <div class="f-row"><label class="f-label">本周遇到的问题</label><textarea class="f-ta" id="wb1">${esc(rv.b1||'')}</textarea></div>
          <div class="f-row"><label class="f-label">任务延误原因</label><textarea class="f-ta" id="wb2">${esc(rv.b2||'')}</textarea></div>
        </div>
        <div class="f-2">
          <div class="f-row"><label class="f-label">时间管理问题</label><textarea class="f-ta" id="wb3">${esc(rv.b3||'')}</textarea></div>
          <div class="f-row"><label class="f-label">下周改进方法</label><textarea class="f-ta" id="wb4">${esc(rv.b4||'')}</textarea></div>
        </div>
        <button class="btn btn-p" id="wbSave">保存改进</button>
      </div>
    </div>

    <div class="tab-pane hidden" data-pane="ai">
      <div class="glass glass-1 lift" style="padding:20px 22px;position:relative;overflow:hidden">
        <div class="sec-t"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M12 3l1.9 5.1L19 10l-5.1 1.9L12 17l-1.9-5.1L5 10l5.1-1.9L12 3z"/></svg>AI 周总结 <span class="sub">本地模板生成 · 含下周建议</span></div>
        <button class="btn btn-p" id="genWeek" style="margin-bottom:.9rem"><svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><polygon points="13 2 3 14 12 14 11 22 21 10 12 10 13 2"/></svg>生成 AI 周总结</button>
        <div id="aiWeekBox">${rv.aiSummary?'<div style="font-size:.88rem;line-height:1.85;color:var(--text2);white-space:pre-wrap">'+esc(rv.aiSummary)+'</div>':'<div class="empty" style="padding:1.4rem"><img class="empty-icon" src="about:blank" alt=""><div class="empty-d">点击按钮，基于本周任务数据自动生成总结、分析与下周建议</div></div>'}</div>
      </div>
    </div>
  </div>`;
}
function drawChart(){
  const c=$('#chart');if(!c)return;
  const dpr=window.devicePixelRatio||1;
  const w=c.offsetWidth,h=c.offsetHeight;
  c.width=w*dpr;c.height=h*dpr;
  const ctx=c.getContext('2d');ctx.scale(dpr,dpr);
  const wk=weekDates();const days=['周一','周二','周三','周四','周五','周六','周日'];
  const data=wk.map(d=>{const l=DB.dailyPlans.filter(t=>t.date===d);return{done:doneCount(l),total:l.length}});
  const pad={t:18,r:14,b:30,l:30};
  const cw=w-pad.l-pad.r,ch=h-pad.t-pad.b;
  ctx.clearRect(0,0,w,h);
  ctx.strokeStyle='rgba(200,210,230,.55)';ctx.lineWidth=1;
  const maxV=Math.max(5,...data.map(d=>d.total));
  for(let i=0;i<=4;i++){const y=pad.t+ch/4*i;ctx.beginPath();ctx.moveTo(pad.l,y);ctx.lineTo(w-pad.r,y);ctx.stroke();
    ctx.fillStyle='#98a2b8';ctx.font='10px sans-serif';ctx.textAlign='right';ctx.fillText(Math.round(maxV*(4-i)/4),pad.l-6,y+3)}
  const bw=Math.min(32,cw/7*.42);
  data.forEach((d,i)=>{
    const x=pad.l+cw/7*i+(cw/7-bw)/2;
    const tH=d.total/maxV*ch,dH=d.done/maxV*ch;
    if(d.total){ctx.fillStyle='rgba(200,183,239,.32)';roundBar(ctx,x,pad.t+ch-tH,bw,tH)}
    if(d.done){const g=ctx.createLinearGradient(0,pad.t+ch-dH,0,pad.t+ch);g.addColorStop(0,'#8ab0ea');g.addColorStop(1,'#a9c8ef');ctx.fillStyle=g;roundBar(ctx,x,pad.t+ch-dH,bw,dH)}
    ctx.fillStyle='#98a2b8';ctx.font='11px sans-serif';ctx.textAlign='center';ctx.fillText(days[i],x+bw/2,h-10);
    if(d.done){ctx.fillStyle='#4a6ea8';ctx.font='bold 11px sans-serif';ctx.fillText(d.done+'/'+d.total,x+bw/2,pad.t+ch-Math.max(tH,dH)-6)}
  });
}
function roundBar(ctx,x,y,w,h){
  const r=Math.min(5,w/2,h/2);
  ctx.beginPath();ctx.moveTo(x,y+h);ctx.lineTo(x,y+r);ctx.quadraticCurveTo(x,y,x+r,y);ctx.lineTo(x+w-r,y);ctx.quadraticCurveTo(x+w,y,x+w,y+r);ctx.lineTo(x+w,y+h);ctx.closePath();ctx.fill();
}
function genWeekSummary(){
  const rv=weekReview();const list=weekTasks();
  const done=doneCount(list),total=list.length;
  const rate=total?Math.round(done/total*100):0;
  const undone=list.filter(t=>!t.done);
  const byCat={};list.forEach(t=>{byCat[t.category]=(byCat[t.category]||0)+1});
  const catLine=Object.entries(byCat).map(([k,v])=>k+' '+v+' 项').join('、');
  const s=rv;
  rv.aiSummary=
'【本周表现总结】\n本周共规划 '+total+' 项任务，完成 '+done+' 项，完成率 '+rate+'%。'+(rate>=80?'整体节奏非常好，保持了稳定的执行力。':rate>=50?'整体稳步推进，仍有提升空间。':'本周推进较慢，别灰心，下周从小事开始找回节奏。')+'\n\n'+
'【完成情况分析】\n任务分布：'+(catLine||'暂无数据')+'。'+(undone.length?'未完成 '+undone.length+' 项：'+undone.slice(0,3).map(t=>'「'+t.title+'」').join('、')+(undone.length>3?' 等':'')+'，建议优先处理高优先级事项。':'所有任务均已按时完成，值得肯定。')+'\n\n'+
'【时间使用分析】\n'+(focusHoursOf(list)===null?'本周暂无有效时间记录（任务缺少起止时间），建议给重要任务加上具体时间段。':'本周按任务起止时间统计的专注时长为 '+focusHoursOf(list).toFixed(1)+' 小时。')+(s.b3?'你提到的时间管理问题：'+s.b3:'建议继续用时间轴规划高能量时段，把重要任务放在上午处理。')+'\n\n'+
'【问题分析】\n'+(s.b1||s.b2?((s.b1?'遇到问题：'+s.b1+'。':'')+(s.b2?'延误原因：'+s.b2+'。':'')):'本周未记录明显问题，可在「问题与改进」中补充，帮助 AI 给出更准的建议。')+'\n\n'+
'【下周建议】\n'+(s.b4?'按你的计划：'+s.b4:'① 周日晚上先列出下周三件最重要的事；② 给每个任务加上具体时间段；③ 每天睡前用 2 分钟写小结。')+'\n\n'+
'【下周重点事项】\n'+(undone.length?'延续未完成：'+undone.map(t=>t.title).join('；'):'保持当前节奏，可适当增加学习类任务，例如继续阅读《认知觉醒》。');
  touch(s);saveData();renderPage();toast('AI 周总结已生成（本地模板）','success');
}
/* ================= AI 技巧库 ================= */
const TIP_CATS=['写作','办公','数据分析','图片生成','编程','学习','生活'];
function vTips(){
  let list=DB.aiTips;
  if(tipCat==='fav')list=list.filter(t=>t.fav);
  else if(tipCat!=='all')list=list.filter(t=>t.category===tipCat);
  if(tipQ)list=list.filter(t=>(t.title+t.desc+t.prompt+(t.scene||'')+(t.tags||[]).join('')).toLowerCase().includes(tipQ));
  const chips=['all',...TIP_CATS,'fav'];
  const chipName={all:'全部',fav:'已收藏'};
  return `
  <div class="page">
    <div class="p-title">AI 技巧库</div>
    <div class="p-sub">收藏和整理实用的 AI 使用方法</div>
    <div class="glass glass-2" style="padding:16px 20px;margin-bottom:16px">
      <div style="display:flex;gap:.6rem;margin-bottom:.8rem">
        <input class="f-input" id="tipQ" placeholder="搜索 AI 技巧、提示词或使用场景……" value="${esc(tipQ)}">
        <button class="btn btn-p" id="tipAdd" style="flex-shrink:0"><svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round"><line x1="12" y1="5" x2="12" y2="19"/><line x1="5" y1="12" x2="19" y2="12"/></svg>新增技巧</button>
      </div>
      <div class="chips">${chips.map(c=>'<button class="chip '+(tipCat===c?'on':'')+'" data-cat="'+c+'">'+(chipName[c]||c)+'</button>').join('')}</div>
    </div>
    ${list.length?'<div class="tips">'+list.map(t=>`
      <div class="glass glass-2 lift tip" data-id="${t.id}">
        <div class="tip-head"><div class="tip-t">${esc(t.title)}</div><span class="tag tag-lv">${esc(t.category)}</span></div>
        <div class="tip-d">${esc(t.desc)}</div>
        ${t.scene?'<div style="font-size:.76rem;color:var(--text3)">适用场景：'+esc(t.scene)+'</div>':''}
        <div class="tip-p">${esc(t.prompt)}</div>
        <div style="display:flex;align-items:center;justify-content:space-between;gap:.4rem;flex-wrap:wrap">
          ${(t.tags&&t.tags.length)?'<div style="display:flex;gap:.35rem;flex-wrap:wrap">'+t.tags.map(g=>'<span class="tag" style="background:rgba(185,217,154,.22);color:#5a8a48">'+esc(g)+'</span>').join('')+'</div>':'<span></span>'}
          <button class="tip-more" data-act="view">查看全文</button>
        </div>
        <div class="tip-acts" style="border-top:1px solid rgba(120,135,170,.1);padding-top:.6rem">
          <button class="icon-btn fav ${t.fav?'on':''}" data-act="fav" title="${t.fav?'取消收藏':'收藏'}"><svg viewBox="0 0 24 24" fill="${t.fav?'currentColor':'none'}" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M20.84 4.61a5.5 5.5 0 0 0-7.78 0L12 5.67l-1.06-1.06a5.5 5.5 0 0 0-7.78 7.78l1.06 1.06L12 21.23l7.78-7.78 1.06-1.06a5.5 5.5 0 0 0 0-7.78z"/></svg></button>
          <button class="icon-btn" data-act="copy" title="复制 Prompt"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="9" y="9" width="13" height="13" rx="2"/><path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1"/></svg></button>
          <button class="icon-btn" data-act="menu" title="更多"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><circle cx="5" cy="12" r="1.7" fill="currentColor" stroke="none"/><circle cx="12" cy="12" r="1.7" fill="currentColor" stroke="none"/><circle cx="19" cy="12" r="1.7" fill="currentColor" stroke="none"/></svg></button>
        </div>
      </div>`).join('')+'</div>'
    :'<div class="glass glass-2"><div class="empty"><img class="empty-icon" src="about:blank" alt=""><div class="empty-t">没有找到相关技巧</div><div class="empty-d">换个关键词，或者新增一条属于你的 AI 技巧</div></div></div>'}
  </div>`;
}
function tipForm(t){
  t=t||{};
  return `
  <div class="f-row"><label class="f-label">标题 *</label><input class="f-input" id="pfT" value="${esc(t.title||'')}" placeholder="例如：让 AI 帮你写周报"></div>
  <div class="f-2">
    <div class="f-row"><label class="f-label">分类</label><select class="f-sel" id="pfC">${TIP_CATS.map(c=>'<option '+(t.category===c?'selected':'')+'>'+c+'</option>').join('')}</select></div>
    <div class="f-row"><label class="f-label">标签（逗号分隔）</label><input class="f-input" id="pfTag" value="${esc((t.tags||[]).join(','))}" placeholder="周报,效率"></div>
  </div>
  <div class="f-row"><label class="f-label">技巧说明</label><textarea class="f-ta" id="pfD" placeholder="一句话说明这个技巧有什么用">${esc(t.desc||'')}</textarea></div>
  <div class="f-row"><label class="f-label">Prompt 内容 *</label><textarea class="f-ta" id="pfP" style="min-height:110px" placeholder="把可直接复制的提示词写在这里……">${esc(t.prompt||'')}</textarea></div>
  <div class="f-row"><label class="f-label">使用案例 / 场景</label><input class="f-input" id="pfS" value="${esc(t.scene||'')}" placeholder="什么时候用它？"></div>
  <label style="display:flex;align-items:center;gap:.45rem;font-size:.82rem;color:var(--text2);cursor:pointer"><input type="checkbox" id="pfF" ${t.fav?'checked':''} style="width:15px;height:15px;accent-color:var(--pink)"> 收藏这条技巧</label>`;
}
function openTipModal(id){
  editingId=id||null;
  const t=id?DB.aiTips.find(x=>x.id===id):null;
  openModal(id?'编辑 AI 技巧':'新增 AI 技巧',tipForm(t),
    '<button class="btn btn-s" id="mCancel">取消</button><button class="btn btn-p" id="mOk">'+(id?'保存':'添加')+'</button>');
  $('#mCancel').onclick=closeModal;
  $('#mOk').onclick=()=>{
    const title=$('#pfT').value.trim(),prompt=$('#pfP').value.trim();
    if(!title||!prompt){toast('标题和 Prompt 内容必填','error');return}
    const data={title,category:$('#pfC').value,desc:$('#pfD').value.trim(),prompt,scene:$('#pfS').value.trim(),
      tags:$('#pfTag').value.split(/[,，]/).map(x=>x.trim()).filter(Boolean),fav:$('#pfF').checked};
    if(editingId){Object.assign(t,data);touch(t)}
    else DB.aiTips.push({id:uid('tip'),...data,createdAt:nowISO(),updatedAt:nowISO()});
    saveData();closeModal();renderPage();toast(editingId?'已保存':'已添加','success');
  };
}

/* ================= 读书会 ================= */
function bookProgress(b){return b.totalPages?Math.min(100,Math.round(b.readPages/b.totalPages*100)):0}
function coverClass(b){let h=0;for(const ch of b.id)h=(h+ch.charCodeAt(0))%4;return 'cv'+h}
function vBooks(){
  const reading=DB.books.filter(b=>b.status==='reading');
  const finished=DB.books.filter(b=>b.status==='finished');
  const cur=reading[0];
  let notes=DB.readingNotes;
  if(noteQ)notes=notes.filter(n=>(n.title+n.content+n.chapter+(n.tags||[]).join('')).toLowerCase().includes(noteQ));
  notes=[...notes].sort((a,b)=>a.createdAt<b.createdAt?1:-1);
  const disc=DB.weeklySummaries.find(s=>s.type==='bookClub')||{};
  return `
  <div class="page">
    <div class="p-title">读书会</div>
    <div class="p-sub">记录阅读进度，沉淀自己的思考</div>

    <div class="glass glass-1 lift" style="padding:22px 24px;margin-bottom:18px">
      <div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:1rem">
        <div class="sec-t" style="margin:0"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M4 19.5A2.5 2.5 0 0 1 6.5 17H20"/><path d="M6.5 2H20v20H6.5A2.5 2.5 0 0 1 4 19.5v-15A2.5 2.5 0 0 1 6.5 2z"/></svg>当前阅读</div>
        <button class="btn btn-s btn-sm" id="bookAdd">+ 添加书籍</button>
      </div>
      ${cur?`
      <div class="book" data-id="${cur.id}">
        <div class="b-cover ${coverClass(cur)}"><div class="cv-t">《${esc(cur.title)}》</div><div class="cv-a">${esc(cur.author)}</div></div>
        <div style="flex:1;min-width:0">
          <div class="b-t">《${esc(cur.title)}》</div>
          <div class="b-a">${esc(cur.author)}</div>
          <div style="display:flex;justify-content:space-between;font-size:.82rem;color:var(--text2);font-weight:600;margin-bottom:.4rem"><span>阅读进度 ${bookProgress(cur)}%</span><span style="color:var(--text3)">${cur.readPages} / ${cur.totalPages} 页</span></div>
          <div class="prog"><div class="prog-f" style="width:${bookProgress(cur)}%"></div></div>
          <div class="b-meta"><span>开始：${esc(cur.startDate||'-')}</span><span>计划完成：${esc(cur.planEnd||'-')}</span></div>
          <div style="display:flex;gap:.45rem;margin-top:.8rem;flex-wrap:wrap">
            <button class="btn btn-s btn-sm" data-act="progress" data-id="${cur.id}">更新进度</button>
            <button class="btn btn-s btn-sm" data-act="finish" data-id="${cur.id}">标记已读完</button>
            <button class="btn btn-s btn-sm" data-act="pause" data-id="${cur.id}">暂停阅读</button>
          </div>
        </div>
      </div>
      ${reading.length>1?'<div style="font-size:.78rem;color:var(--text3);margin-top:.8rem">另有 '+reading.length-1+' 本在读：'+reading.slice(1).map(b=>'《'+esc(b.title)+'》').join('、')+'</div>':''}`
      :'<div class="empty"><img class="empty-icon" src="about:blank" alt=""><div class="empty-t">暂无在读图书</div><div class="empty-d">点击右上角「添加书籍」开始阅读之旅</div></div>'}
    </div>

    <div class="tabs" id="bookTabs">
      <button class="tab-btn on" data-tab="notes">读书笔记 <span style="opacity:.6">${notes.length}</span></button>
      <button class="tab-btn" data-tab="quotes">金句收藏 <span style="opacity:.6">${DB.quotes.length}</span></button>
      <button class="tab-btn" data-tab="discuss">读书会讨论</button>
      <button class="tab-btn" data-tab="shelf">已读书架 <span style="opacity:.6">${finished.length}</span></button>
    </div>

    <div class="tab-pane" data-pane="notes">
      <div class="glass glass-2" style="padding:18px 20px">
        <div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:.8rem;gap:.6rem;flex-wrap:wrap">
          <input class="f-input" id="noteQ" placeholder="搜索笔记……" value="${esc(noteQ)}" style="flex:1;min-width:180px">
          <button class="btn btn-p btn-sm" id="noteAdd" style="flex-shrink:0">+ 新增笔记</button>
        </div>
        ${notes.length?notes.map(n=>{
          const bk=DB.books.find(b=>b.id===n.bookId);
          return `<div class="note" data-id="${n.id}">
          <div style="display:flex;justify-content:space-between;align-items:flex-start;gap:.5rem">
            <div><div class="note-t">${esc(n.title)}</div><div class="note-c">${bk?'《'+esc(bk.title)+'》 · ':''}${esc(n.chapter)}</div></div>
            <div class="t-acts">
              <button class="icon-btn" data-act="menu" title="更多"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><circle cx="5" cy="12" r="1.7" fill="currentColor" stroke="none"/><circle cx="12" cy="12" r="1.7" fill="currentColor" stroke="none"/><circle cx="19" cy="12" r="1.7" fill="currentColor" stroke="none"/></svg></button>
            </div>
          </div>
          <div class="note-b">${esc(n.content)}</div>
          ${n.thought?'<div class="note-th">'+esc(n.thought)+'</div>':''}
          <div style="display:flex;gap:.4rem;flex-wrap:wrap;margin-top:.5rem;align-items:center">
            <span style="font-size:.72rem;color:var(--muted)">${fmtDT(n.createdAt)}</span>
            ${(n.tags||[]).map(g=>'<span class="tag tag-cat">'+esc(g)+'</span>').join('')}
          </div>
          ${n.aiSum?'<div class="note-th" style="border-color:rgba(169,200,239,.6);font-style:normal"><b style="color:var(--blue)">AI 总结：</b>'+esc(n.aiSum)+'</div>':''}
        </div>`}).join(''):'<div class="empty" style="padding:1.4rem"><div class="empty-d">暂无读书笔记，读到的感悟记下来，以后就是宝藏</div></div>'}
      </div>
    </div>

    <div class="tab-pane hidden" data-pane="quotes">
      <div class="glass glass-2" style="padding:18px 20px">
        <div style="display:flex;justify-content:flex-end;margin-bottom:.8rem">
          <button class="btn btn-s btn-sm" id="quoteAdd">+ 添加金句</button>
        </div>
        ${DB.quotes.length?DB.quotes.map(q=>{
          const bk=DB.books.find(b=>b.id===q.bookId);
          return `<div class="quote" data-id="${q.id}">
          <div style="display:flex;justify-content:space-between;align-items:flex-start;gap:.5rem">
            <div class="quote-t">“${esc(q.text)}”</div>
            <button class="icon-btn danger" data-act="delQuote" title="删除" style="flex-shrink:0"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M3 6h18"/><path d="M19 6v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6m3 0V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2"/></svg></button>
          </div>
          <div class="quote-s">${bk?'《'+esc(bk.title)+'》 · ':''}${esc(q.chapter)}${q.page?' · 第 '+q.page+' 页':''}</div>
          ${q.feeling?'<div style="font-size:.78rem;color:var(--text3);margin-top:.35rem">'+esc(q.feeling)+'</div>':''}
        </div>`}).join(''):'<div class="empty" style="padding:1.4rem"><div class="empty-d">把打动你的句子收藏在这里</div></div>'}
      </div>
    </div>

    <div class="tab-pane hidden" data-pane="discuss">
      <div class="glass glass-2" style="padding:18px 20px">
        <div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:.9rem">
          <div class="sec-t" style="margin:0"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M17 21v-2a4 4 0 0 0-4-4H5a4 4 0 0 0-4 4v2"/><circle cx="9" cy="7" r="4"/><path d="M23 21v-2a4 4 0 0 0-3-3.87"/><path d="M16 3.13a4 4 0 0 1 0 7.75"/></svg>读书会讨论</div>
          <button class="btn btn-p btn-sm" id="discSave">保存</button>
        </div>
        <div class="f-2">
          <div class="f-row"><label class="f-label">下次讨论时间</label><input class="f-input" id="dcTime" value="${esc(disc.time||'周四 20:00')}"></div>
          <div class="f-row"><label class="f-label">当前讨论主题</label><input class="f-input" id="dcTopic" value="${esc(disc.topic||'如何建立长期主义思维')}"></div>
        </div>
        <div class="f-2">
          <div class="f-row"><label class="f-label">参与成员</label><input class="f-input" id="dcMembers" value="${esc(disc.members||'小羊咩咩和书友们')}"></div>
          <div class="f-row"><label class="f-label">讨论问题</label><input class="f-input" id="dcQ" value="${esc(disc.question||'如何在快节奏中保持长期主义？')}"></div>
        </div>
        <div class="f-row"><label class="f-label">讨论记录</label><textarea class="f-ta" id="dcLog" placeholder="记录上次讨论的要点……">${esc(disc.log||'')}</textarea></div>
      </div>
    </div>

    <div class="tab-pane hidden" data-pane="shelf">
      <div class="glass glass-2" style="padding:18px 20px">
        ${finished.length?finished.map(b=>`
          <div class="task" data-id="${b.id}">
            <div class="b-cover ${coverClass(b)}" style="width:42px;height:58px;border-radius:8px"><div class="cv-t" style="font-size:.5rem">《${esc(b.title)}》</div></div>
            <div class="t-body">
              <div class="t-title">《${esc(b.title)}》</div>
              <div class="t-desc">${esc(b.author)}</div>
              <div class="t-meta"><span class="tag tag-time">${esc(b.startDate||'')} 读完</span>${b.rating?'<span class="tag tag-cat">'+'★'.repeat(b.rating)+'</span>':''}</div>
            </div>
            <div class="t-acts">
              <button class="icon-btn" data-act="rate" title="评分"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><polygon points="12 2 15.09 8.26 22 9.27 17 14.14 18.18 21.02 12 17.77 5.82 21.02 7 14.14 2 9.27 8.91 8.26 12 2"/></svg></button>
              <button class="icon-btn danger" data-act="delBook" title="删除"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M3 6h18"/><path d="M19 6v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6m3 0V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2"/></svg></button>
            </div>
          </div>`).join(''):'<div class="empty" style="padding:1.4rem"><div class="empty-d">读完的书会出现在这里，一年后再看会很有成就感</div></div>'}
      </div>
    </div>
  </div>`;
}

/* ================= 时事热点 ================= */
const NEWS_CATS=['科技','AI','财经','国际','社会','商业','制造业','供应链'];
function vNews(){
  let list=[...DB.newsItems].sort((a,b)=>a.time<b.time?1:-1);
  let filtered=list;
  if(newsCat==='fav')filtered=list.filter(n=>n.fav);
  else if(newsCat!=='all')filtered=list.filter(n=>n.category===newsCat);
  const showTop=newsCat==='all';
  const top=showTop?filtered.slice(0,3):[];
  const rest=showTop?filtered.slice(3):filtered;
  const favN=DB.newsItems.filter(n=>n.fav).length;
  const starSvg='<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><polygon points="12 2 15.09 8.26 22 9.27 17 14.14 18.18 21.02 12 17.77 5.82 21.02 7 14.14 2 9.27 8.91 8.26 12 2"/></svg>';
  const newsSvg='<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M4 22h16a2 2 0 0 0 2-2V4a2 2 0 0 0-2-2H8a2 2 0 0 0-2 2v16a2 2 0 0 1-2 2zm0 0a2 2 0 0 1-2-2v-9c0-1.1.9-2 2-2h2"/><path d="M18 14h-8"/><path d="M15 18h-5"/><path d="M10 6h8v4h-8V6z"/></svg>';
  return `
  <div class="page">
    <div class="p-title">时事热点</div>
    <div class="p-sub">快速了解今天值得关注的重要信息 <span class="tag" style="background:rgba(247,231,186,.5);color:#96702e;margin-left:.3rem">手动录入内容 · 非实时新闻</span></div>
    <div class="glass glass-2" style="padding:14px 18px;margin-bottom:16px">
      <div style="display:flex;gap:.6rem;margin-bottom:.7rem;flex-wrap:wrap">
        <div class="chips" style="flex:1">${['all',...NEWS_CATS,'fav'].map(c=>'<button class="chip '+(newsCat===c?'on':'')+'" data-cat="'+c+'">'+(c==='all'?'全部':c==='fav'?('已收藏'+(favN?' '+favN:'')):c)+'</button>').join('')}</div>
        <button class="btn btn-p btn-sm" id="newsAdd" style="flex-shrink:0;align-self:flex-start">+ 添加热点</button>
      </div>
      <button class="btn btn-s btn-sm" id="genBrief"><svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><polygon points="13 2 3 14 12 14 11 22 21 10 12 10 13 2"/></svg>生成今日热点简报</button>
      <div id="briefBox" style="margin-top:.7rem"></div>
    </div>
    ${showTop?`
    <div class="glass glass-1 lift" style="padding:14px 20px 8px;margin-bottom:16px">
      <div class="sec-t">${starSvg}今日重点 <span class="sub">最新 3 条 · 下方列表不再重复</span></div>
      ${top.length?top.map((n,i)=>newsItemHTML(n,i+1)).join(''):'<div class="empty" style="padding:1.4rem"><div class="empty-d">暂无热点，点击上方「添加热点」录入第一条</div></div>'}
    </div>
    <div class="glass glass-2" style="padding:14px 20px 8px">
      <div class="sec-t">${newsSvg}更多热点 <span class="sub">${rest.length} 条 · 按时间倒序</span></div>
      ${rest.length?rest.map((n,i)=>newsItemHTML(n,i+4)).join(''):(filtered.length?'<div class="empty" style="padding:1.2rem"><div class="empty-d">全部热点已列入「今日重点」</div></div>':'<div class="empty" style="padding:1.4rem"><div class="empty-d">该分类下暂无内容</div></div>')}
    </div>`:`
    <div class="glass glass-2" style="padding:14px 20px 8px">
      <div class="sec-t">${newsSvg}热点列表 <span class="sub">${filtered.length} 条 · 按时间倒序</span></div>
      ${filtered.length?filtered.map((n,i)=>newsItemHTML(n,i+1)).join(''):'<div class="empty" style="padding:1.4rem"><div class="empty-d">该分类下暂无内容</div></div>'}
    </div>`}
  </div>`;
}
function newsItemHTML(n,idx){
  const read=DB.aiReads.find(r=>r.newsId===n.id);
  return `
  <div class="news" data-id="${n.id}">
    <div class="news-i">${idx}</div>
    <div style="flex:1;min-width:0">
      <div class="news-t" data-act="view">${esc(n.title)}${n.fav?' <svg width="11" height="11" viewBox="0 0 24 24" fill="#e06a94" stroke="#e06a94" stroke-width="2" style="vertical-align:-1px"><path d="M20.84 4.61a5.5 5.5 0 0 0-7.78 0L12 5.67l-1.06-1.06a5.5 5.5 0 0 0-7.78 7.78l1.06 1.06L12 21.23l7.78-7.78 1.06-1.06a5.5 5.5 0 0 0 0-7.78z"/></svg>':''}</div>
      <div class="news-s">${esc(n.summary)}</div>
      <div class="news-m">
        <span class="tag tag-cat">${esc(n.category)}</span>
        <span>${relTime(n.time)}</span>
        <span>${esc(n.source||'手动添加')}</span>
      </div>
      ${read?'<div class="note-th" style="margin-top:.45rem;font-style:normal"><b style="color:var(--blue)">AI 解读：</b>'+esc(read.text)+'</div>':''}
    </div>
    <div class="t-acts"><button class="icon-btn" data-act="menu" title="更多"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><circle cx="5" cy="12" r="1.7" fill="currentColor" stroke="none"/><circle cx="12" cy="12" r="1.7" fill="currentColor" stroke="none"/><circle cx="19" cy="12" r="1.7" fill="currentColor" stroke="none"/></svg></button></div>
  </div>`;
}
function doAiRead(n){
  let r=DB.aiReads.find(x=>x.newsId===n.id);
  if(!r){r={id:uid('air'),newsId:n.id,text:aiReadNews(n),createdAt:nowISO()};DB.aiReads.push(r)}
  else r.text=aiReadNews(n);
  saveData();renderPage();toast('AI 解读已生成（本地模板）','success');
}
function openNewsDetail(id){
  const n=DB.newsItems.find(x=>x.id===id);if(!n)return;
  const read=DB.aiReads.find(r=>r.newsId===n.id);
  openModal(esc(n.title),
    '<div class="news-m" style="margin-bottom:.7rem"><span class="tag tag-cat">'+esc(n.category)+'</span><span>'+relTime(n.time)+'</span><span>'+esc(n.source||'手动添加')+'</span></div>'+
    '<div style="font-size:.9rem;line-height:1.85;color:var(--text2);white-space:pre-wrap">'+esc(n.summary)+'</div>'+
    (read?'<div class="note-th" style="margin-top:.8rem;font-style:normal"><b style="color:var(--blue)">AI 解读：</b>'+esc(read.text)+'</div>':''),
    '<button class="btn btn-s" id="mCancel">关闭</button><button class="btn btn-s" id="mFav">'+(n.fav?'取消收藏':'收藏')+'</button><button class="btn btn-p" id="mAi">AI 解读</button>');
  $('#mCancel').onclick=closeModal;
  $('#mFav').onclick=()=>{n.fav=!n.fav;touch(n);saveSoon();closeModal();renderPage()};
  $('#mAi').onclick=()=>{closeModal();doAiRead(n)};
}
function newsMenu(n){
  return [
    {label:'AI 解读',onClick:()=>doAiRead(n)},
    {label:n.fav?'取消收藏':'收藏',onClick:()=>{n.fav=!n.fav;touch(n);saveSoon();renderPage()}},
    {label:'编辑…',onClick:()=>openNewsModal(n.id)},
    {label:'删除',danger:true,onClick:()=>confirmDialog('删除热点','确定删除「'+esc(n.title)+'」吗？','删除',true,()=>{DB.newsItems=DB.newsItems.filter(x=>x.id!==n.id);DB.aiReads=DB.aiReads.filter(r=>r.newsId!==n.id);saveData();renderPage();toast('已删除','success')})}
  ];
}
function aiReadNews(n){
  return '发生了什么：'+n.title+'。'+n.summary+'\n为什么重要：该事件属于「'+n.category+'」领域，可能对行业走向和日常决策产生连锁影响。\n可能的影响：短期关注相关产业链价格波动与政策跟进，中期留意上下游供需变化。\n与我们的关系：采购工作中可重点关注交期、报价与供应商稳定性，必要时提前沟通锁价。\n后续值得关注：官方通报、行业数据更新与同类事件进展。';
}
/* ================= 页面事件绑定 ================= */
function bindPage(){
  /* ---- 每日计划 ---- */
  if(page==='daily'){
    const list=$('#taskList');
    if(list)list.onclick=e=>{
      const act=e.target.closest('[data-act]');if(!act)return;
      const row=act.closest('.task');if(!row)return;
      const t=DB.dailyPlans.find(x=>x.id===row.dataset.id);if(!t)return;
      if(act.dataset.act==='toggle'){t.done=!t.done;touch(t);saveSoon();renderPage()}
      else if(act.dataset.act==='menu')openMenu(todoMenu(t),act);
    };
    const quick=()=>{
      const inp=$('#quickTask');const v=inp.value.trim();if(!v)return;
      DB.dailyPlans.push({id:uid('task'),title:v,desc:'',priority:'mid',category:'工作',date:selDate,startTime:'',endTime:'',remind:'',done:false,createdAt:nowISO(),updatedAt:nowISO()});
      inp.value='';saveData();renderPage();toast('已添加','success');
    };
    $('#quickAdd').onclick=quick;
    $('#quickTask').onkeydown=e=>{if(e.key==='Enter')quick()};
    $('#fullAdd').onclick=()=>openTaskModal(null,selDate);
    $('#dPrev').onclick=()=>{selDate=addDays(selDate,-1);renderPage()};
    $('#dNext').onclick=()=>{selDate=addDays(selDate,1);renderPage()};
    $('#dToday').onclick=()=>{selDate=todayStr();renderPage()};
    $('#dPick').onchange=e=>{if(e.target.value){selDate=e.target.value;renderPage()}};
    const rvHead=$('#rvHead');
    if(rvHead)rvHead.onclick=()=>{
      rvHead.classList.toggle('open');
      $('#rvBody').classList.toggle('hidden');
    };
    $('#rvSave').onclick=()=>{
      let rv=DB.weeklySummaries.find(s=>s.type==='dailyReview'&&s.date===selDate);
      if(!rv){rv={id:uid('rv'),type:'dailyReview',date:selDate,createdAt:nowISO(),updatedAt:nowISO()};DB.weeklySummaries.push(rv)}
      rv.how=$('#rv1').value.trim();rv.result=$('#rv2').value.trim();rv.tomorrow=$('#rv3').value.trim();
      touch(rv);saveData();toast('小结已保存','success');renderPage();
    };
  }
  /* ---- 待办事项 ---- */
  if(page==='todo'){
    $$('#main .chip[data-f]').forEach(c=>c.onclick=()=>{todoFilter=c.dataset.f;renderPage()});
    $$('#main .chip[data-p]').forEach(c=>c.onclick=()=>{todoPri=c.dataset.p;renderPage()});
    $$('#main .chip[data-c]').forEach(c=>c.onclick=()=>{todoCat=c.dataset.c;renderPage()});
    $('#todoQ').oninput=e=>{todoQ=e.target.value.toLowerCase();renderPage();const inp=$('#todoQ');inp.focus();inp.setSelectionRange(inp.value.length,inp.value.length)};
    $('#todoAdd').onclick=()=>openTaskModal(null,todoFilter==='today'?todayStr():todoFilter==='tomorrow'?addDays(todayStr(),1):'');
    const tl=$('#todoList');
    if(tl)tl.onclick=e=>{
      const act=e.target.closest('[data-act]');if(!act)return;
      const row=act.closest('.task');if(!row)return;
      const t=DB.dailyPlans.find(x=>x.id===row.dataset.id);if(!t)return;
      if(act.dataset.act==='toggle'){t.done=!t.done;touch(t);saveSoon();renderPage()}
      else if(act.dataset.act==='menu')openMenu(todoMenu(t),act);
    };
  }
  /* ---- 本周总结 ---- */
  if(page==='weekly'){
    const tabs=$('#weekTabs');
    if(tabs)tabs.onclick=e=>{
      const btn=e.target.closest('.tab-btn');if(!btn)return;
      tabs.querySelectorAll('.tab-btn').forEach(b=>b.classList.toggle('on',b===btn));
      $$('#main .tab-pane').forEach(p=>p.classList.toggle('hidden',p.dataset.pane!==btn.dataset.tab));
      if(btn.dataset.tab==='trend')requestAnimationFrame(drawChart);
    };
    $$('#main [data-act="postpone"]').forEach(b=>b.onclick=()=>{
      const t=DB.dailyPlans.find(x=>x.id===b.dataset.id);if(!t)return;
      const d=new Date();d.setDate(d.getDate()+1);
      t.date=d.getFullYear()+'-'+String(d.getMonth()+1).padStart(2,'0')+'-'+String(d.getDate()).padStart(2,'0');
      touch(t);saveData();renderPage();toast('已移到明天','success');
    });
    $('#waSave').onclick=()=>{const rv=weekReview();rv.a1=$('#wa1').value.trim();rv.a2=$('#wa2').value.trim();rv.a3=$('#wa3').value.trim();rv.a4=$('#wa4').value.trim();touch(rv);saveData();toast('本周成果已保存','success')};
    $('#wbSave').onclick=()=>{const rv=weekReview();rv.b1=$('#wb1').value.trim();rv.b2=$('#wb2').value.trim();rv.b3=$('#wb3').value.trim();rv.b4=$('#wb4').value.trim();touch(rv);saveData();toast('问题与改进已保存','success')};
    $('#genWeek').onclick=genWeekSummary;
  }
  /* ---- AI 技巧库 ---- */
  if(page==='tips'){
    $('#tipQ').oninput=e=>{tipQ=e.target.value.toLowerCase();renderPage();const inp=$('#tipQ');inp.focus();inp.setSelectionRange(inp.value.length,inp.value.length)};
    $('#tipAdd').onclick=()=>openTipModal(null);
    $$('#main .chip').forEach(c=>c.onclick=()=>{tipCat=c.dataset.cat;renderPage()});
    $$('#main .tip').forEach(card=>card.onclick=e=>{
      const act=e.target.closest('[data-act]');if(!act)return;
      const id=card.dataset.id;const t=DB.aiTips.find(x=>x.id===id);if(!t)return;
      const a=act.dataset.act;
      if(a==='fav'){t.fav=!t.fav;touch(t);saveSoon();renderPage()}
      else if(a==='view'){
        openModal(esc(t.title),
          '<div style="font-size:.78rem;color:var(--text3);margin-bottom:.6rem">'+esc(t.category)+(t.scene?' · '+esc(t.scene):'')+'</div>'+
          '<div class="tip-p" style="-webkit-line-clamp:unset;display:block;max-height:46vh;overflow-y:auto">'+esc(t.prompt)+'</div>',
          '<button class="btn btn-s" id="mCancel">关闭</button><button class="btn btn-p" id="mCopy">复制 Prompt</button>');
        $('#mCancel').onclick=closeModal;
        $('#mCopy').onclick=()=>{
          const done=()=>toast('Prompt 已复制','success');
          if(navigator.clipboard&&navigator.clipboard.writeText)navigator.clipboard.writeText(t.prompt).then(done).catch(()=>{fallbackCopy(t.prompt);done()});
          else{fallbackCopy(t.prompt);done()}
        };
      }
      else if(a==='copy'){
        const done=()=>toast('Prompt 已复制','success');
        if(navigator.clipboard&&navigator.clipboard.writeText)navigator.clipboard.writeText(t.prompt).then(done).catch(()=>{fallbackCopy(t.prompt);done()});
        else{fallbackCopy(t.prompt);done()}
      }
      else if(a==='menu')openMenu([
        {label:'编辑…',onClick:()=>openTipModal(id)},
        {label:'删除',danger:true,onClick:()=>confirmDialog('删除技巧','确定删除「'+esc(t.title)+'」吗？','删除',true,()=>{DB.aiTips=DB.aiTips.filter(x=>x.id!==id);saveData();renderPage();toast('已删除','success')})}
      ],act);
    });
  }
  /* ---- 读书会 ---- */
  if(page==='books'){
    $('#bookAdd').onclick=openBookModal;
    const cur=DB.books.find(b=>b.status==='reading');
    if(cur){
      $$('#main [data-act="progress"]').forEach(b=>b.onclick=()=>{
        const bk=DB.books.find(x=>x.id===b.dataset.id);
        openModal('更新阅读进度',
          '<div class="f-row"><label class="f-label">已读页数（共 '+bk.totalPages+' 页）</label><input type="number" class="f-input" id="pgN" min="0" max="'+bk.totalPages+'" value="'+bk.readPages+'"></div>',
          '<button class="btn btn-s" id="mCancel">取消</button><button class="btn btn-p" id="mOk">保存</button>');
        $('#mCancel').onclick=closeModal;
        $('#mOk').onclick=()=>{const n=parseInt($('#pgN').value)||0;bk.readPages=Math.max(0,Math.min(bk.totalPages,n));touch(bk);saveData();closeModal();renderPage();toast('进度已更新','success')};
      });
      $$('#main [data-act="finish"]').forEach(b=>b.onclick=()=>{
        const bk=DB.books.find(x=>x.id===b.dataset.id);
        confirmDialog('标记已读完','恭喜读完《'+esc(bk.title)+'》！将移入已读书架。','确认',false,()=>{bk.status='finished';bk.readPages=bk.totalPages;touch(bk);saveData();renderPage();toast('已移入书架 🎉','success')});
      });
      $$('#main [data-act="pause"]').forEach(b=>b.onclick=()=>{
        const bk=DB.books.find(x=>x.id===b.dataset.id);
        confirmDialog('暂停阅读','暂停后《'+esc(bk.title)+'》将暂时从「当前阅读」移出，可随时恢复。','暂停',false,()=>{bk.status='paused';touch(bk);saveData();renderPage();toast('已暂停','success')});
      });
    }
    const bookTabs=$('#bookTabs');
    if(bookTabs)bookTabs.onclick=e=>{
      const btn=e.target.closest('.tab-btn');if(!btn)return;
      bookTabs.querySelectorAll('.tab-btn').forEach(b=>b.classList.toggle('on',b===btn));
      $$('#main .tab-pane').forEach(p=>p.classList.toggle('hidden',p.dataset.pane!==btn.dataset.tab));
    };
    $('#noteAdd').onclick=()=>openNoteModal(null);
    $('#noteQ').oninput=e=>{noteQ=e.target.value.toLowerCase();renderPage();const inp=$('#noteQ');inp.focus();inp.setSelectionRange(inp.value.length,inp.value.length)};
    $('#quoteAdd').onclick=openQuoteModal;
    $('#discSave').onclick=()=>{
      let d=DB.weeklySummaries.find(s=>s.type==='bookClub');
      if(!d){d={id:uid('bc'),type:'bookClub',createdAt:nowISO(),updatedAt:nowISO()};DB.weeklySummaries.push(d)}
      d.time=$('#dcTime').value.trim();d.topic=$('#dcTopic').value.trim();d.members=$('#dcMembers').value.trim();d.question=$('#dcQ').value.trim();d.log=$('#dcLog').value.trim();
      touch(d);saveData();toast('讨论信息已保存','success');
    };
    $$('#main .note').forEach(card=>card.onclick=e=>{
      const act=e.target.closest('[data-act]');if(!act)return;
      const id=card.dataset.id;const n=DB.readingNotes.find(x=>x.id===id);if(!n)return;
      const a=act.dataset.act;
      if(a==='menu')openMenu([
        {label:'AI 总结',onClick:()=>{
          n.aiSum='核心观点：'+n.content.slice(0,60)+(n.content.length>60?'……':'')+'\n关键词：'+((n.tags&&n.tags.length)?n.tags.join('、'):'阅读、思考')+'\n行动建议：把这条笔记与「'+(n.chapter||'当前章节')+'」上下文结合，尝试在工作或生活中应用一次。';
          touch(n);saveData();renderPage();toast('AI 总结已生成（本地模板）','success');
        }},
        {label:'编辑…',onClick:()=>openNoteModal(id)},
        {label:'删除',danger:true,onClick:()=>confirmDialog('删除笔记','确定删除笔记「'+esc(n.title)+'」吗？','删除',true,()=>{DB.readingNotes=DB.readingNotes.filter(x=>x.id!==id);saveData();renderPage();toast('已删除','success')})}
      ],act);
    });
    $$('#main .quote').forEach(card=>card.onclick=e=>{
      const act=e.target.closest('[data-act]');if(!act)return;
      const q=DB.quotes.find(x=>x.id===card.dataset.id);if(!q)return;
      confirmDialog('删除金句','确定删除这条金句吗？','删除',true,()=>{DB.quotes=DB.quotes.filter(x=>x.id!==q.id);saveData();renderPage();toast('已删除','success')});
    });
    $$('#main [data-act="rate"]').forEach(b=>b.onclick=()=>{
      const bk=DB.books.find(x=>x.id===b.dataset.id);
      openModal('为《'+esc(bk.title)+'》评分',
        '<div style="display:flex;gap:.4rem;justify-content:center;padding:.6rem 0">'+[1,2,3,4,5].map(i=>'<button class="icon-btn rate-star" data-v="'+i+'" style="width:38px;height:38px"><svg width="26" height="26" viewBox="0 0 24 24" fill="'+(bk.rating>=i?'#f7b97e':'none')+'" stroke="#f7b97e" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><polygon points="12 2 15.09 8.26 22 9.27 17 14.14 18.18 21.02 12 17.77 5.82 21.02 7 14.14 2 9.27 8.91 8.26 12 2"/></svg></button>').join('')+'</div>',
        '<button class="btn btn-s" id="mCancel">取消</button>');
      $('#mCancel').onclick=closeModal;
      $$('.rate-star').forEach(s=>s.onclick=()=>{bk.rating=parseInt(s.dataset.v);touch(bk);saveData();closeModal();renderPage();toast('评分已保存','success')});
    });
    $$('#main [data-act="delBook"]').forEach(b=>b.onclick=()=>{
      const bk=DB.books.find(x=>x.id===b.dataset.id);
      confirmDialog('删除书籍','确定删除《'+esc(bk.title)+'》吗？相关笔记和金句会一并删除。','删除',true,()=>{
        DB.books=DB.books.filter(x=>x.id!==bk.id);
        DB.readingNotes=DB.readingNotes.filter(n=>n.bookId!==bk.id);
        DB.quotes=DB.quotes.filter(q=>q.bookId!==bk.id);
        saveData();renderPage();toast('已删除','success');
      });
    });
  }
  /* ---- 时事热点 ---- */
  if(page==='news'){
    $$('#main .chip').forEach(c=>c.onclick=()=>{newsCat=c.dataset.cat;renderPage()});
    $('#newsAdd').onclick=()=>openNewsModal(null);
    $('#genBrief').onclick=()=>{
      const list=[...DB.newsItems].sort((a,b)=>a.time<b.time?1:-1).slice(0,5);
      if(!list.length){toast('暂无热点可生成','error');return}
      $('#briefBox').innerHTML='<div style="padding:.8rem 1rem;border-radius:var(--r-l);background:rgba(107,138,253,.06);border:1px solid rgba(107,138,253,.14);font-size:.8rem;line-height:1.8;color:var(--text2)"><b style="color:var(--blue)">今日 '+list.length+' 条重点新闻</b><br>'+list.map((n,i)=>'①②③④⑤'[i]+' '+esc(n.title)+' —— '+esc(n.summary.slice(0,40))+(n.summary.length>40?'……':'')).join('<br>')+'</div>';
      toast('简报已生成（本地模板）','success');
    };
    $$('#main .news').forEach(card=>card.onclick=e=>{
      const n=DB.newsItems.find(x=>x.id===card.dataset.id);if(!n)return;
      const act=e.target.closest('[data-act]');
      if(act&&act.dataset.act==='menu'){e.stopPropagation();openMenu(newsMenu(n),act);return}
      openNewsDetail(n.id);
    });
  }
}
function fallbackCopy(text){
  const ta=document.createElement('textarea');ta.value=text;ta.style.position='fixed';ta.style.opacity='0';
  document.body.appendChild(ta);ta.select();try{document.execCommand('copy')}catch(e){}ta.remove();
}
/* ---- 书籍 / 笔记 / 金句 / 热点 弹窗 ---- */
function openBookModal(){
  openModal('添加书籍',
    '<div class="f-row"><label class="f-label">书名 *</label><input class="f-input" id="bfT" placeholder="例如：认知觉醒"></div>'+
    '<div class="f-row"><label class="f-label">作者</label><input class="f-input" id="bfA" placeholder="作者名字"></div>'+
    '<div class="f-2"><div class="f-row"><label class="f-label">总页数</label><input type="number" class="f-input" id="bfP" min="1" value="300"></div>'+
    '<div class="f-row"><label class="f-label">计划完成日期</label><input type="date" class="f-input" id="bfE"></div></div>'+
    '<div class="f-row"><label class="f-label">开始日期</label><input type="date" class="f-input" id="bfS" value="'+todayStr()+'"></div>',
    '<button class="btn btn-s" id="mCancel">取消</button><button class="btn btn-p" id="mOk">添加</button>');
  $('#mCancel').onclick=closeModal;
  $('#mOk').onclick=()=>{
    const title=$('#bfT').value.trim();if(!title){toast('请填写书名','error');return}
    DB.books.push({id:uid('book'),title,author:$('#bfA').value.trim(),totalPages:parseInt($('#bfP').value)||300,readPages:0,status:'reading',startDate:$('#bfS').value||todayStr(),planEnd:$('#bfE').value,rating:0,createdAt:nowISO(),updatedAt:nowISO()});
    saveData();closeModal();renderPage();toast('书籍已添加','success');
  };
}
function openNoteModal(id){
  const n=id?DB.readingNotes.find(x=>x.id===id):null;
  const bookOpts=DB.books.map(b=>'<option value="'+b.id+'" '+((n&&n.bookId===b.id)?'selected':'')+'>《'+esc(b.title)+'》</option>').join('');
  openModal(id?'编辑笔记':'新增笔记',
    '<div class="f-row"><label class="f-label">笔记标题 *</label><input class="f-input" id="nfT" value="'+esc(n?n.title:'')+'"></div>'+
    '<div class="f-2"><div class="f-row"><label class="f-label">所属书籍</label><select class="f-sel" id="nfB">'+(bookOpts||'<option value="">（未关联）</option>')+'</select></div>'+
    '<div class="f-row"><label class="f-label">所属章节</label><input class="f-input" id="nfC" value="'+esc(n?n.chapter:'')+'"></div></div>'+
    '<div class="f-row"><label class="f-label">原文摘录 *</label><textarea class="f-ta" id="nfN">'+esc(n?n.content:'')+'</textarea></div>'+
    '<div class="f-row"><label class="f-label">自己的思考</label><textarea class="f-ta" id="nfTh">'+esc(n?n.thought||'':'')+'</textarea></div>'+
    '<div class="f-row"><label class="f-label">标签（逗号分隔）</label><input class="f-input" id="nfTag" value="'+esc(n?(n.tags||[]).join(','):'')+'"></div>',
    '<button class="btn btn-s" id="mCancel">取消</button><button class="btn btn-p" id="mOk">'+(id?'保存':'添加')+'</button>');
  $('#mCancel').onclick=closeModal;
  $('#mOk').onclick=()=>{
    const title=$('#nfT').value.trim(),content=$('#nfN').value.trim();
    if(!title||!content){toast('标题和原文摘录必填','error');return}
    const data={title,bookId:$('#nfB').value,chapter:$('#nfC').value.trim(),content,thought:$('#nfTh').value.trim(),
      tags:$('#nfTag').value.split(/[,，]/).map(x=>x.trim()).filter(Boolean)};
    if(id){Object.assign(n,data);touch(n)}
    else DB.readingNotes.push({id:uid('note'),...data,createdAt:nowISO(),updatedAt:nowISO()});
    saveData();closeModal();renderPage();toast(id?'已保存':'已添加','success');
  };
}
function openQuoteModal(){
  const bookOpts=DB.books.map(b=>'<option value="'+b.id+'">《'+esc(b.title)+'》</option>').join('');
  openModal('添加金句',
    '<div class="f-row"><label class="f-label">金句内容 *</label><textarea class="f-ta" id="qfT" placeholder="把打动你的句子写在这里……"></textarea></div>'+
    '<div class="f-row"><label class="f-label">来源书籍</label><select class="f-sel" id="qfB">'+(bookOpts||'<option value="">（未关联）</option>')+'</select></div>'+
    '<div class="f-2"><div class="f-row"><label class="f-label">来源章节</label><input class="f-input" id="qfC"></div>'+
    '<div class="f-row"><label class="f-label">页码</label><input type="number" class="f-input" id="qfP" min="1"></div></div>'+
    '<div class="f-row"><label class="f-label">自己的感受</label><textarea class="f-ta" id="qfF"></textarea></div>',
    '<button class="btn btn-s" id="mCancel">取消</button><button class="btn btn-p" id="mOk">添加</button>');
  $('#mCancel').onclick=closeModal;
  $('#mOk').onclick=()=>{
    const text=$('#qfT').value.trim();if(!text){toast('请填写金句内容','error');return}
    DB.quotes.push({id:uid('quote'),text,bookId:$('#qfB').value,chapter:$('#qfC').value.trim(),page:$('#qfP').value,feeling:$('#qfF').value.trim(),createdAt:nowISO(),updatedAt:nowISO()});
    saveData();closeModal();renderPage();toast('金句已收藏','success');
  };
}
function openNewsModal(id){
  const n=id?DB.newsItems.find(x=>x.id===id):null;
  openModal(id?'编辑热点':'添加热点',
    '<div class="f-row"><label class="f-label">新闻标题 *</label><input class="f-input" id="wfT" value="'+esc(n?n.title:'')+'"></div>'+
    '<div class="f-row"><label class="f-label">内容摘要 *</label><textarea class="f-ta" id="wfS">'+esc(n?n.summary:'')+'</textarea></div>'+
    '<div class="f-2"><div class="f-row"><label class="f-label">分类</label><select class="f-sel" id="wfC">'+NEWS_CATS.map(c=>'<option '+(n&&n.category===c?'selected':'')+'>'+c+'</option>').join('')+'</select></div>'+
    '<div class="f-row"><label class="f-label">来源</label><input class="f-input" id="wfSrc" value="'+esc(n?n.source||'':'')+'" placeholder="如：新华网"></div></div>',
    '<button class="btn btn-s" id="mCancel">取消</button><button class="btn btn-p" id="mOk">'+(id?'保存':'添加')+'</button>');
  $('#mCancel').onclick=closeModal;
  $('#mOk').onclick=()=>{
    const title=$('#wfT').value.trim(),summary=$('#wfS').value.trim();
    if(!title||!summary){toast('标题和摘要必填','error');return}
    const data={title,summary,category:$('#wfC').value,source:$('#wfSrc').value.trim()||'手动添加'};
    if(id){Object.assign(n,data);touch(n)}
    else DB.newsItems.push({id:uid('news'),time:nowISO(),fav:false,...data,createdAt:nowISO(),updatedAt:nowISO()});
    saveData();closeModal();renderPage();toast(id?'已保存':'已添加','success');
  };
}
/* ================= AI 助手（本地模板 + 可选 API） ================= */
const QUICK={
  daily:['帮我安排明天的计划','总结今天的工作重点','今天还有什么没完成？','给我一点今日鼓励'],
  todo:['收集箱里有什么','有哪些已逾期的任务','未来 7 天要做什么','帮我把任务排一排'],
  weekly:['生成本周总结','本周完成率怎么样','下周应该怎么安排','帮我分析时间使用'],
  tips:['帮我优化 Prompt','推荐一条办公技巧','怎么写好提示词','收藏的技巧有哪些'],
  books:['总结当前这本书','推荐一本值得读的书','整理我的读书笔记','最近读到哪里了'],
  news:['总结今天的热点新闻','哪条新闻和我最相关','生成今日简报','帮我解读头条']
};
function renderQuick(){
  const box=$('#aiQuick');if(!box)return;
  box.innerHTML=(QUICK[page]||QUICK.daily).map(q=>'<button class="ai-q">'+q+'</button>').join('');
  box.querySelectorAll('.ai-q').forEach(b=>b.onclick=()=>{const ci=$('#chatInput');if(ci)ci.value=b.textContent;askAI(b.textContent)});
}
function localAIReply(q){
  const list=todayTasks();const done=doneCount(list);
  const wk=weekTasks();const wDone=doneCount(wk);
  if(/明天|安排.*计划|计划.*明天/.test(q)){
    const undone=list.filter(t=>!t.done);
    return '好的呀，给你一份明日计划草案：\n① 上午（高能量时段）：处理高优先级事项'+(undone.length?'，建议先完成今天遗留的「'+undone[0].title+'」':'')+'\n② 下午：沟通类工作（跟进供应商 / 会议）\n③ 晚上：阅读 20 分钟 + 写今日小结\n到「每日计划」里点「详细添加」，可以把它落成正式任务哦。';
  }
  if(/今天.*(重点|总结|完成)|总结今天/.test(q)){
    return '今天共 '+list.length+' 项任务，已完成 '+done+' 项'+(list.length?'，完成率 '+Math.round(done/list.length*100)+'%':'')+'。\n'+(done===list.length&&list.length?'全部完成，太棒了！':'未完成 '+(list.length-done)+' 项，别急，重要的先做完就很好。')+'\n记得在「今日小结」里记录三件开心的小事～';
  }
  if(/周总结|本周总结/.test(q)){go('weekly');setTimeout(genWeekSummary,80);return '已切换到「本周总结」并为你生成 AI 周总结，往下看就好。'}
  if(/本周|完成率|时间使用/.test(q)){
    return '本周共规划 '+wk.length+' 项任务，完成 '+wDone+' 项，完成率 '+(wk.length?Math.round(wDone/wk.length*100):0)+'%。\n建议把高优先级任务安排在上午专注时段，沟通类事项集中到下午。';
  }
  if(/优化.*prompt|prompt.*优化|写好提示词|提示词/.test(q)){
    return '优化 Prompt 记住五要素：角色 + 任务 + 背景 + 限制条件 + 输出格式。\n例如把「帮我写周报」改成：\n「你是资深采购顾问（角色），请根据以下工作内容写周报（任务），面向部门领导（背景），突出数据和风险（限制），分四段：完成/亮点/问题/计划（格式）。」\n更多例子可以去「AI 技巧库」看看。';
  }
  if(/推荐.*(书|读)|值得读/.test(q)){
    return '结合你在做采购、又在学管理，推荐《高效能人士的七个习惯》：「要事第一」和「双赢思维」两章对供应商谈判和团队协作都特别实用。读完可以在「读书会」记录笔记哦。';
  }
  if(/热点|新闻|简报|头条/.test(q)){
    const top=[...DB.newsItems].sort((a,b)=>a.time<b.time?1:-1).slice(0,3);
    if(!top.length)return '今天还没有录入热点，去「时事热点」页点「添加热点」试试。';
    return '今日重点新闻：\n'+top.map((n,i)=>'①②③'[i]+' '+n.title+'（'+n.category+'）').join('\n')+'\n想深入看哪条，可以在热点列表点「AI 解读」。';
  }
  if(/笔记|读书|书/.test(q)){
    const b=DB.books.find(x=>x.status==='reading');
    if(b)return '你正在读《'+b.title+'》，进度 '+bookProgress(b)+'%（'+b.readPages+'/'+b.totalPages+' 页）。'+(DB.readingNotes.length?'已有 '+DB.readingNotes.length+' 篇笔记。':'')+'\n继续加油，每天 20 分钟就很棒。';
    return '现在没有在读的书，去「读书会」添加一本开始吧。';
  }
  if(/鼓励|加油|累|烦/.test(q))return '抱抱你～工作再忙也要记得喝水和休息。今天已经完成的事情都值得肯定，没完成的明天再继续，你比自己想象中做得更好 💗';
  return '我是小羊咩咩助手，现在运行在本地模板模式。\n我在「'+PAGES[page]+'」栏目，可以帮你：\n· 安排计划 / 总结任务\n· 生成周总结\n· 优化 Prompt\n· 总结书籍和新闻\n试试下方的快捷按钮，或在设置里配置 AI 接口获得更智能的回复。';
}
async function askAI(q){
  if(!q||!q.trim())return;
  const q2=q.trim();
  addChatMsg(q2,'user');
  const ci=$('#chatInput');if(ci)ci.value='';
  if(DB.settings.aiEnabled&&DB.settings.aiUrl&&DB.settings.aiKey){
    try{
      const resp=await fetch(DB.settings.aiUrl,{method:'POST',
        headers:{'Content-Type':'application/json','Authorization':'Bearer '+DB.settings.aiKey},
        body:JSON.stringify({model:DB.settings.aiModel||'gpt-4o-mini',messages:[{role:'system',content:'你是「小羊咩咩个人工作台」的助手，当前栏目：'+PAGES[page]+'。用温柔简洁的中文回答。'},{role:'user',content:q2}]})});
      if(!resp.ok)throw new Error('http '+resp.status);
      const data=await resp.json();
      const txt=(data.choices&&data.choices[0]&&data.choices[0].message&&data.choices[0].message.content)||'（接口返回为空）';
      aiFail=false;updateAiMode();
      addChatMsg(txt,'bot');return;
    }catch(e){
      aiFail=true;updateAiMode();
      addChatMsg('（AI 接口连接失败，已切换为本地模板回复）','bot');
      addChatMsg(localAIReply(q2),'bot');return;
    }
  }
  setTimeout(()=>addChatMsg(localAIReply(q2),'bot'),350);
}
function addChatMsg(text,who){
  const body=$('#chatBody');
  const w=body.querySelector('.af-welcome');if(w)w.remove();
  const d=document.createElement('div');d.className='msg '+who;d.textContent=text;
  body.appendChild(d);
  const sc=$('#chatBodyScroll');if(sc)sc.scrollTop=sc.scrollHeight;
  $('#rBadge').classList.add('hidden');
}
function aiWelcome(){
  const body=$('#chatBody');
  body.innerHTML='<div class="af-welcome"><img src="about:blank" alt=""><div class="aw-t">咩～我是小羊咩咩助手</div><div class="aw-d">当前为「'+aiStatusText()+'」。我在「'+PAGES[page]+'」栏目，可以帮你安排计划、总结任务、生成周总结、优化 Prompt、总结书籍和新闻。<br>试试下方快捷问题，或直接输入你的问题。</div></div>';
}
function openAI(){
  $('#aiFull').classList.remove('hidden');
  document.body.style.overflow='hidden';
  $('#afPage').textContent='当前栏目：'+PAGES[page];
  $('#rBadge').classList.add('hidden');
  updateAiMode();renderQuick();
  if(!$('#chatBody').querySelector('.msg'))aiWelcome();
  setTimeout(()=>{const ci=$('#chatInput');if(ci)ci.focus()},80);
}
function closeAI(){
  $('#aiFull').classList.add('hidden');
  document.body.style.overflow='';
}

/* ================= 设置与数据管理 ================= */
function openSettings(){
  $('#setUserName').value=DB.settings.userName;
  $('#setWeather').value=DB.settings.weather||'多云 24°C';
  $('#aiEnabled').checked=!!DB.settings.aiEnabled;
  $('#aiUrl').value=DB.settings.aiUrl||'';
  $('#aiKey').value=DB.settings.aiKey||'';
  $('#aiModel').value=DB.settings.aiModel||'';
  updateStorageInfo();
  $('#setPanel').classList.add('open');
}
function updateStorageInfo(){
  try{
    const raw=localStorage.getItem(STORAGE_KEY)||'';
    const kb=(new Blob([raw]).size/1024).toFixed(1);
    $('#storageInfo').textContent='约 '+kb+' KB · '+DB.backups.length+' 份内部备份 · 最后保存 '+(DB.settings.lastSavedAt?fmtDT(DB.settings.lastSavedAt):'-');
  }catch(e){$('#storageInfo').textContent='读取失败'}
}
function openBackupMgr(){
  const list=DB.backups;
  openModal('备份管理',
    list.length?list.map(b=>`
      <div class="set-item no-click" style="margin-bottom:.6rem">
        <div style="flex:1;min-width:0">
          <div class="set-l">${esc(b.reason)} ${b.important?'<span class="tag tag-cat">重要</span>':''}</div>
          <div class="set-d">${fmtDT(b.createdAt)} · v${esc(b.version)} · 任务${b.counts?b.counts.dailyPlans:0} / 技巧${b.counts?b.counts.aiTips:0} / 书${b.counts?b.counts.books:0} / 热点${b.counts?b.counts.newsItems:0}</div>
        </div>
        <div style="display:flex;gap:.25rem;flex-shrink:0">
          <button class="btn btn-s btn-sm" data-bk="restore" data-id="${b.id}">恢复</button>
          <button class="btn btn-s btn-sm" data-bk="export" data-id="${b.id}">导出</button>
          <button class="btn btn-s btn-sm" data-bk="star" data-id="${b.id}">${b.important?'取消重要':'标重要'}</button>
          <button class="btn btn-d btn-sm" data-bk="del" data-id="${b.id}">删除</button>
        </div>
      </div>`).join('')
    :'<div class="empty" style="padding:1.5rem"><div class="empty-d">暂无内部备份，点「立即备份」创建第一份</div></div>',
    '<button class="btn btn-s" id="mCancel">关闭</button>');
  $('#mCancel').onclick=closeModal;
  $('#mBody').onclick=e=>{
    const btn=e.target.closest('[data-bk]');if(!btn)return;
    const b=DB.backups.find(x=>x.id===btn.dataset.id);if(!b)return;
    const act=btn.dataset.bk;
    if(act==='export'){
      downloadJSON({app:'小羊咩咩个人工作台',version:b.version,exportedAt:nowISO(),data:b.data},'小羊咩咩工作台备份_'+b.createdAt.slice(0,10)+'.json');
      toast('备份已导出','success');
    }else if(act==='star'){b.important=!b.important;saveData();openBackupMgr()}
    else if(act==='del'){
      if(b.important){toast('重要备份不能删除，请先取消重要标记','error');return}
      confirmDialog('删除备份','确定删除这份备份吗？','删除',true,()=>{DB.backups=DB.backups.filter(x=>x.id!==b.id);saveData();openBackupMgr();toast('已删除','success')});
    }else if(act==='restore'){
      confirmDialog('恢复备份','将用 '+fmtDT(b.createdAt)+' 的备份覆盖当前数据（系统会先为当前数据自动备份一次）。确定继续吗？','恢复',true,()=>{
        makeBackup('恢复备份前自动备份');
        const keep=DB.backups;
        DB=Object.assign(JSON.parse(JSON.stringify(DEFAULT_DATA)),JSON.parse(JSON.stringify(b.data)));
        DB.backups=keep;
        saveData();closeModal();go(DB.settings.activePage||'daily');
        $('#userName').textContent=DB.settings.userName;
        toast('备份已恢复','success');
      });
    }
  };
}
function importFlow(file){
  const reader=new FileReader();
  reader.onload=()=>{
    let obj;
    try{obj=JSON.parse(reader.result)}catch(e){toast('文件不是有效的 JSON','error');return}
    if(!obj||typeof obj!=='object'||obj.app!=='小羊咩咩个人工作台'||!obj.data){toast('文件校验失败：不是本工作台的备份文件','error');return}
    if(!obj.version){toast('文件校验失败：缺少版本号','error');return}
    const d=obj.data;
    const cnt=k=>Array.isArray(d[k])?d[k].length:0;
    openModal('导入数据',
      '<div class="warn-box" style="margin-bottom:.8rem">备份时间：'+esc(obj.exportedAt||'未知')+' · 版本 '+esc(obj.version)+'<br>内容：任务 '+cnt('dailyPlans')+' / 技巧 '+cnt('aiTips')+' / 书籍 '+cnt('books')+' / 笔记 '+cnt('readingNotes')+' / 热点 '+cnt('newsItems')+'</div>'+
      '<label style="display:flex;align-items:flex-start;gap:.45rem;font-size:.84rem;color:var(--text2);margin-bottom:.6rem;cursor:pointer"><input type="radio" name="impMode" value="merge" checked style="margin-top:.2rem;accent-color:var(--blue)"><span><b>合并导入</b><br><span style="font-size:.74rem;color:var(--text3)">按唯一 ID 去重，相同 ID 保留较新版本，不影响现有数据</span></span></label>'+
      '<label style="display:flex;align-items:flex-start;gap:.45rem;font-size:.84rem;color:var(--text2);cursor:pointer"><input type="radio" name="impMode" value="overwrite" style="margin-top:.2rem;accent-color:var(--blue)"><span><b>覆盖导入</b><br><span style="font-size:.74rem;color:var(--text3)">完全替换当前数据（会先自动创建一次内部备份）</span></span></label>',
      '<button class="btn btn-s" id="mCancel">取消</button><button class="btn btn-p" id="mOk">开始导入</button>');
    $('#mCancel').onclick=closeModal;
    $('#mOk').onclick=()=>{
      const mode=document.querySelector('input[name="impMode"]:checked').value;
      if(mode==='overwrite'){
        makeBackup('覆盖导入前自动备份');
        const keep=DB.backups;
        DB=Object.assign(JSON.parse(JSON.stringify(DEFAULT_DATA)),d);
        DB.backups=keep;
        saveData();closeModal();go(DB.settings.activePage||'daily');
        $('#userName').textContent=DB.settings.userName;
        toast('覆盖导入完成','success');
      }else{
        let added=0,updated=0,conflict=0;
        ['dailyPlans','weeklySummaries','aiTips','books','readingNotes','quotes','newsItems','aiReads'].forEach(k=>{
          if(!Array.isArray(d[k]))return;
          d[k].forEach(item=>{
            if(!item||!item.id){conflict++;return}
            const idx=DB[k].findIndex(x=>x.id===item.id);
            if(idx===-1){DB[k].push(item);added++}
            else{
              const oldT=DB[k][idx].updatedAt||'',newT=item.updatedAt||'';
              if(newT>oldT){DB[k][idx]=item;updated++}else conflict++;
            }
          });
        });
        saveData();closeModal();renderPage();
        toast('合并完成：新增 '+added+' 条，更新 '+updated+' 条'+(conflict?'，保留现有 '+conflict+' 条':''),'success');
      }
    };
  };
  reader.onerror=()=>toast('文件读取失败','error');
  reader.readAsText(file);
}

/* ================= 初始化 ================= */
function aiModeOnline(){return !!(DB.settings.aiEnabled&&DB.settings.aiUrl&&DB.settings.aiKey&&DB.settings.aiTestOk&&!aiFail)}
function aiStatusText(){
  const cfg=!!(DB.settings.aiEnabled&&DB.settings.aiUrl&&DB.settings.aiKey);
  if(cfg&&aiFail)return '连接失败，已切回本地助手模式';
  if(cfg&&DB.settings.aiTestOk)return 'AI 在线';
  return '本地助手模式';
}
function updateAiMode(){
  const on=aiModeOnline();
  const st=aiStatusText();
  const tag=$('#aiModeTag');if(tag){tag.textContent=st;tag.classList.toggle('on',on)}
  const sub=$('#aiSubText');if(sub)sub.textContent=on?'已连接自定义接口':'温柔陪伴，随时待命';
  const note=$('#aiNote');if(note)note.textContent=on?'已连接自定义 API · 回复内容仅供参考':(aiFail?'连接失败 · 已自动使用本地模板回复':'本地助手模式 · 回复由内置模板生成，仅供参考');
}
function initHeader(){
  const d=new Date();
  $('#dateNow').textContent=d.getFullYear()+'年'+(d.getMonth()+1)+'月'+d.getDate()+'日 星期'+'日一二三四五六'[d.getDay()];
  const h=d.getHours();
  $('#greetWord').textContent=h<11?'早安':h<13?'午安':h<18?'下午好':'晚上好';
  $('#userName').textContent=DB.settings.userName;
  $('#weatherNow').textContent=DB.settings.weather||'多云 24°C';
}
function initEvents(){
  $$('.nav-item').forEach(n=>n.addEventListener('click',()=>go(n.dataset.page)));
  $('#menuBtn').onclick=()=>{$('#sidebar').classList.add('open');$('#sideMask').classList.add('open')};
  $('#sideMask').onclick=()=>{$('#sidebar').classList.remove('open');$('#sideMask').classList.remove('open')};
  $('#setBtn').onclick=openSettings;
  $('#setClose').onclick=()=>{
    DB.settings.userName=$('#setUserName').value.trim()||'小羊咩咩';
    DB.settings.weather=$('#setWeather').value.trim()||'多云 24°C';
    DB.settings.aiEnabled=$('#aiEnabled').checked;
    DB.settings.aiUrl=$('#aiUrl').value.trim();
    DB.settings.aiKey=$('#aiKey').value.trim();
    DB.settings.aiModel=$('#aiModel').value.trim();
    if(aiCfgDirty){DB.settings.aiTestOk=false;aiFail=false;aiCfgDirty=false}
    saveData();$('#userName').textContent=DB.settings.userName;
    $('#weatherNow').textContent=DB.settings.weather;
    updateAiMode();
    $('#setPanel').classList.remove('open');toast('设置已保存','success');
  };
  $('#mClose').onclick=closeModal;
  $('#mask').addEventListener('click',e=>{if(e.target===$('#mask'))closeModal()});
  document.addEventListener('keydown',e=>{if(e.key==='Escape'){closeModal();closeMenu();$('#setPanel').classList.remove('open');closeAI()}});
  /* AI 全屏助手 */
  $('#chatSend').onclick=()=>askAI($('#chatInput').value);
  $('#chatInput').onkeydown=e=>{if(e.key==='Enter')askAI($('#chatInput').value)};
  $('#robot').onclick=openAI;
  $('#aiClose').onclick=closeAI;
  $('#aiMin').onclick=()=>{closeAI();toast('已最小化，点右下角小羊随时回来')};
  ['aiEnabled','aiUrl','aiKey','aiModel'].forEach(id=>{const el=$('#'+id);if(el){el.addEventListener('input',()=>{aiCfgDirty=true});el.addEventListener('change',()=>{aiCfgDirty=true})}});
  /* Settings actions */
  $('#setPanel').addEventListener('click',e=>{
    const item=e.target.closest('.set-item[data-set]');if(!item)return;
    const act=item.dataset.set;
    if(act==='save'){saveData();updateStorageInfo();toast('已保存','success')}
    else if(act==='backup'){const b=makeBackup('手动备份');if(b){exportAll();updateStorageInfo();toast('已创建内部备份并下载 JSON','success')}}
    else if(act==='backups')openBackupMgr();
    else if(act==='export'){exportAll();updateStorageInfo()}
    else if(act==='import')$('#fileInput').click();
    else if(act==='clearPage'){
      const name=PAGES[page];
      confirmDialog('清空栏目','确定清空「'+name+'」的全部数据吗？系统会先自动备份。','清空',true,()=>{
        makeBackup('清空「'+name+'」前自动备份');
        if(page==='daily'||page==='todo')DB.dailyPlans=[];
        else if(page==='weekly')DB.weeklySummaries=DB.weeklySummaries.filter(s=>s.type==='bookClub');
        else if(page==='tips')DB.aiTips=[];
        else if(page==='books'){DB.books=[];DB.readingNotes=[];DB.quotes=[]}
        else if(page==='news'){DB.newsItems=[];DB.aiReads=[]}
        saveData();renderPage();updateStorageInfo();toast('「'+name+'」已清空','success');
      });
    }
    else if(act==='clearDemo'){
      const has=['dailyPlans','aiTips','books','readingNotes','quotes','newsItems'].some(k=>DB[k].some(x=>x.demo));
      if(!has){toast('没有可清除的示例数据','error');return}
      confirmDialog('清除示例数据','将删除所有首次使用生成的演示数据，你自己添加的内容不受影响。','清除',true,clearDemoData);
    }
    else if(act==='reset'){
      openModal('重置全部数据',
        '<div class="warn-box" style="margin-bottom:.9rem">此操作会清空所有任务、技巧、书籍、热点和设置。系统会先自动创建一份内部备份，之后可在「备份管理」中恢复。</div>'+
        '<div class="f-row"><label class="f-label">请输入「确认清空」以继续</label><input class="f-input" id="resetConfirm" placeholder="确认清空"></div>',
        '<button class="btn btn-s" id="mCancel">取消</button><button class="btn btn-d" id="mOk">重置全部数据</button>');
      $('#mCancel').onclick=closeModal;
      $('#mOk').onclick=()=>{
        if($('#resetConfirm').value.trim()!=='确认清空'){toast('请输入「确认清空」','error');return}
        makeBackup('重置全部数据前自动备份');
        const keep=DB.backups;
        DB=JSON.parse(JSON.stringify(DEFAULT_DATA));
        DB.backups=keep;DB.settings.demoCleared=true;
        saveData();closeModal();initHeader();go('daily');updateStorageInfo();
        toast('已重置，可从备份管理中恢复','success');
      };
    }
  });
  $('#aiTest').onclick=async()=>{
    const url=$('#aiUrl').value.trim(),key=$('#aiKey').value.trim();
    if(!url||!key){toast('请先填写 API 地址和 Key','error');return}
    toast('正在测试连接……');
    try{
      const resp=await fetch(url,{method:'POST',headers:{'Content-Type':'application/json','Authorization':'Bearer '+key},
        body:JSON.stringify({model:$('#aiModel').value.trim()||'gpt-4o-mini',messages:[{role:'user',content:'ping'}],max_tokens:5})});
      if(!resp.ok)throw new Error('http '+resp.status);
      DB.settings.aiTestOk=true;aiFail=false;saveData();updateAiMode();
      toast('连接成功，AI 接口可用','success');
    }catch(e){DB.settings.aiTestOk=false;saveData();updateAiMode();toast('连接失败：'+e.message,'error')}
  };
  $('#fileInput').onchange=e=>{const f=e.target.files[0];if(f)importFlow(f);e.target.value=''};
  window.addEventListener('resize',()=>{if(page==='weekly')drawChart()});
}
/* ---- 启动 ---- */
loadData();
initHeader();
initEvents();
updateAiMode();
const hashQ=new URLSearchParams(location.hash.slice(1));
const hashPage=hashQ.get('page');
go(hashPage&&PAGES[hashPage]?hashPage:(DB.settings.activePage&&PAGES[DB.settings.activePage]?DB.settings.activePage:'daily'));
if(!hashQ.has('nowelcome')&&!localStorage.getItem('sheep_wb_welcomed')){
  localStorage.setItem('sheep_wb_welcomed','1');
  setTimeout(()=>{
    openModal('欢迎来到小羊咩咩工作台 🌸',
      '<div style="font-size:.86rem;line-height:1.9;color:var(--text2)">所有数据仅保存在当前浏览器中。<br>建议定期点击「设置 → 立即备份」下载 JSON 文件。<br>更换浏览器、清理浏览器数据或移动到其他设备时，需要通过导入备份恢复数据。<br><br>已为你准备了一些示例数据，熟悉后可在「设置 → 清除示例数据」中删除。</div>',
      '<button class="btn btn-p" id="mCancel">开始体验</button>');
    $('#mCancel').onclick=closeModal;
  },400);
}
window.__SHEEP_ASSETS__={avatar:"data:image/webp;base64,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",checklist:"data:image/webp;base64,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",news:"data:image/webp;base64,UklGRsZwAABXRUJQVlA4WAoAAAAQAAAA/wEA/wEAQUxQSI8ZAAABGcdtG0kS5Pb83PkHXMfMbgQR/Z8A/vQGvEhSvGA8jTypBDKc4gNq0kiMnRdSYUq6DFLnYpKnA+4FVr9U6WH/f93lytkwMzMzMzMzMzMzM4mZmZmZmZmZmZkZijMePPN8fyc0n1uFRher1V8aubrdwnOrpQm6SuWpQtYpjquQ5SpYearwKY4WK08VrOwqZD3FKFh5ik+4shar+ysmXM0UjxYra7EKjdxbRzq6VcharEKjYGUdaeQqZE2oQstVyHqK2SpkXfhtFbJuFbI+xbgKWRce3d6ugtW4Cp/iBF3NVMFqNI2rnGIUrOwq5MparO5TnKAra6SfbhVa3ipkuV+NdOQqvFiFLFch6xSzFVqLVWg0VfgUc6uQNVWwsquQ9S98qzD95f66CrmyFiuf4mixuq6C1YQrTzFBV6PFKjS6WPkUR4uVNUXEBEzApcUw/w/z/zD/D/P/MP8P8/8w/w/z/zD/v1eCH4QH4BF4yB6gdwb31bvxpr1Fb1N9Tdv99YA8So/YQ/FwvVsP2P1yXwDA21Gqf4NevVfnrXiPas6WP1pP3KOGAX7X3pLX6UV7Pd6DgXHf4L673+4Peb1775hUQ5Q9Ck/eI1QBIELsHwD1r8rz9voMwLRH5iE4/OFLHpj75/57d9KKf7Puh7t7E163t6r+XarpCYc+Uw0AfAABor9F4B16mZ6vu1uN/LTH77F6JB6qDP2vd6Lr7Xozal+vV2mvmpsH7Qk4MUPVgIH++j0lb1L0CUb83fM/GiMwsCuvyF3EN+9tuLsamafocXtXMOh3fbZegb/7GPQ9Lg8TBqkPte/Iq7HGtjUuD9wz0QRAHFR4C9Z4FsZisOx8+V6x16Jm5aF7TpD6IGJw9GGQifIRuuiKmpPgN30ugAwgqtdNn6gmsEYkpCv3RfUcRxCqCfHTnhtUzwIuoxc1mXwwyuh7yyZSu6O6FnALKWso4siP8fiM7anreBfaXrXRD09WbSGgdluyRuKxex7WaiKqPhyfc9oYVOu30Ph4ZXULemoYHpUX6jD079K0WvN4GF6ep+wNeCNes+flV6/oqzFY+qw8FehfEaFaqwQ8UA/e+Yc/NJs+Q8/TmV6AJ+1BqhF4Ep4P9D9RzSGP1S4/WL/pch6Hhw0A3d4z8vRB7K+h7YoX5un4DYCcHYGn6smCiKH6lKfu/FPg8F+cxwICODSTR91j8xi5u8djGkAM5RmA4YtdXcdzgFyx7pQeNzc8zRmAByI4uelJDoFssXMjNKa9J4fAQQ+JY6PPL2x/B+6nXAIPSptTq1u+w/9uh0duOe4y3FQ+C6xISqtQ/WB++pO0AkAQcwqc9e1xTHVLh49fOHZaU2B9LLT1dr81FzzmnQNAFB+pdR4R9JPIMcfQIa3cfL+xeazmXHQ0tS4+bmT3K/eyIfb0HL8QOevtdDmi9ifmCWrHgItHPXpP2OvyGo1JV8yEcpa37qVxQn1feCMA8AgDQAH5DzzigNfmRHkyJ/EAXrhVoOvJPtLTgn4GDDAB9OzzOI0QiBw1AN1bIcjt7PmpMIj93MnIbV+HXeFdTt2+IzGoGZDbCl+9Cw53y2cJgA+DCDmu56v1Crmb9Z6B6QAQMIiZ4yB0nbHkala+YDDiS/TaOZrHZHdY8dS37mZ2fu8QjfBObdnsYh65Zw4grHjrY0DHQs19/gDZ4VV4sQC5FcUXCRBhxut8IhK41j8IgbBj7R5j3Qp14S1AmHLue3+61hpLd6K67wN77rD7Gi/Ex3Am2a3CpMWH6NIPneFInjaYNf64y5nmQvL/1i7AUZseBdB1XDpse/g0QG6jeDnGQZaH47x5GUdoe2Mcx5aw719aw2ksOMxA4x6du3MZf9cLtA6+29PkMlbAE+Zt3PoYR0GBKxEwiAXmfvjCL4mjENC+Jga5CAO+QHfrKACs7B10Nnxz9nzbnMXDAoFDjpgrqXL8a+IsyiBMvPvzA8pNZDCx+IGfHQCUi2iwkQ9n+t8tcJSloo3Q/YFfDHWsV54xrXVKWln29089q9MZvFEryxYCUL9VfptJxQz9rh+z9hWOTt3ACWPnDhLRDgOxtNlLcMGJLmBJHD9IrLvuy/JyXLn9uuqnGc2DIFqu71JTQZlOn+bJGCSiXfop4m25uf/SC8pwOHCfbQaFjTd79j4zTN9yL0eKpvMh+ZHPxkTLYe3Ny7C7iDSQX+LpWWS5N6x3puFWu+29vxR2Y+X6/m1x4IlWQtexd2E24cAHZwtxYFm65ZRTU2Yi1D9A/fmOzYu2E8Wf8wNLMHK+IgCEViNkbZ2LCQf4HZ8jK91630v1xokeRBnF9nX22f/Cb18FTrDt+FE2WnPLpsfsmHs+we+wcPvj0uJcuMRR+9no1pEu3e74+b3T2oQM8CRER4DLsQ/FmRmij+NnNgEQgQCAcIXjFptHOOozVkQQ/SSc497mwf7TagUQzvKAYJ1NTh5bEFzmshW2iadc7ZXvvbBMl1G3kWnWOd9rsNNGAOE0jxxrmFO22jJGOM8ZW9pl4YftA+Q8hCPNUnzWJgMAXQewYpJVxm8KJ0o0bG+VMW+IGxGwuVWwlxsBsN9yq9CNEChGqxxjDbF6AlA32yrN1qjGy1tbJcqV4MatAu9M1hpvlCtvcSZ9s41yOxdyJkWr+FHOBIuNgm0rzqTZKgdcrTNZbhV8x1pXUjbLMWdwJZlZ8CLs6kgW22XekzMjNxKHdo12wUV/YEdONPRvMQywjQupHGGa5bMdSP2pTYP9293HmEbbYNp45zG6YBzsVzaUOCRUrhbmndVlpyHz1KvbBy2d1ZyY271cqYGw6oRStZbjLzsQJr7BWz/AWbwyt2AjIP/L7nOhk9jo78LODYccu3HrQPE+djaYrXwkbD1jv/X3279nANrmLaoftfmRZttusrEALF9z49k3vklPlhVRaB436rWa1fOr5z93x8HsTwFsni1vb8hW6oRb6AWwz8fYEkYXse50o/X/oc8VDN91MkxPQPiB/xuG9+/9OmwHYPoHWgeW3+Pzwfxngulfhs+pnC+bWwkdHeOT+rbuUikdErY72nQXndCIHD/7Y39peiVkWY+SUqX2778pG170hMbB7cX7cZa7o885Fbn+zr8JENG/XUvOue3qt1DfNvg0LJptuEt9o3rk/MPhETDA6bIlu97ghqO7B4/trz8aTKzSdutXAyrX61vqMwz0xtV3Gn1M56D7PichJxSHLp4EVv3vnwAD/rEWQRxYAArXeUeL7mWJHyThJ+ws5gJDYX2aK5sKAx62C5JADFQREAGg++CLnnrRqnSgFS+4PSzeOOcjf1Lk+tSaa+3SDkQMli0XXftC19k1cLIr3NlehVfqnr/ERI+cXxM+MAbv5luYc813tOuyAcNLd6yx2lpu8sZ+CGw4EgDEwUUEgLapc655zmXMWtZ/e9ytse5u3yufv8Tb4N+P7ACIwb/Udsy9zBk9vz++7DMjWkqaOOerX21qg1P3LMSQO2/UDXzSln4cfqsrYO+fsMZdmKDzCnccggCMuaM5d3Sdnfi7/2IGqykxh0Fy9Je9qAHw3Q7feogC0DX1gNC+zeRQTeW0Ijov5wZ6c7+JlzF8SBNheH/wSZvlfK3L4XaXnXRzuRtn7LJw8dLpqeNB4SN/5M4cbdIZJsEFi7jJT3VgTrb4twNJUHA8AghUXrI/+5mVe3UcDgQQjri00+hds1xrWf14EC55t5hzjdocTrnwNCDnvsIJRadUe0ruhS/sksTKuXKwvpkOibgAcvHzb+OOcBmnyskabt0hvSjIzZ+U9SAHJBBHnJCj5fcG6IAC7vAOQeVk2HwkHHDARU8FCDn6MxYcEKaehBz+N2wxtJMFkp+KnH67pqGcCW9ySW43/qkZytECHws5/sdvH7pZ8HYOzvX6/rfjuZ0vh5z/mtZ0Ojf4OZD7z74ch7Phz7kXWPBuG1xN4TquEDY8bjvXIvaj86dNhBUvp92xEAC6r/YCRZhxn/fuVArlcdtOG3dr7xem3LfVnfgvsVVpFucHGHPCdu5k0R+EAA9r5l+QzJlsBqN+vuGupGCWSbfuSrqmWgX7TnEk2fSplE22/t6OpPWgcwo2DXvk3Qh+06lv0Cj41TPdiH7Dvv/4k6Y2Wfrl3Agx6VJ/9mptgjO6EQC8BRj1WLmStolWGTvPlSSyyrlGuZI5MOtduJIbtMsrcc1uxN+kXZadz410bmgX/NluJ7I6DHuTVzukiRZKPqxhsvs8eUiz8V53Z5f17uI79smBfFKYdbvVDwHpPhK77LDHJDjR27lOq/Rc2Qy40VuDVX/ZL4MbTbeySvt90pHMmmiV/70U5hcHAxEHw6iTvzmcKIU7ssp3nO5GwPrNjLLDWnCl20ajnDhXruTnwKgbgI7En9ooHUvhSmt3NUrrbGcyrsMopU5n8u9hlWXOZLRVehe5ku6LWgVtruRgmuVcrmQRavgqp7bLhm1upPv92uWIOW6ka9PdzJL8YzeCmzvX1dyOUXD0FbqR5R//zN/tVmWT5HJO7USEaR94xOXcnUmApbNdCAmc+N8mgSbBiOhAqurwr75cNAmyTjdCHPbT8rIJbtyNADrxmmDUM7gS4hutb5RP4EqABf9iTZtcmTvBNmtEk+zoULD57ib5Y96h4E/cuEU2aHMprV/DIj1TXQp2XGkQXK1T6dvbIv94iUvBxplBxp3KqWyyp0Hw3WodisprWeSEex4QOQ38wB6D4A+OGQC6jIANNrHI1N3Vf46zuL5FcPQVOhQsNgm+3BiH0mOTKz/+BHcyzSbY9dhxEORGaBMs+vhnJehEVjYYBVd4Ui/c6PIOq+BjHbYZIAeyYIFZsGjC1fTSgdStbxf0/sIV363FfWCGYYAb/BpnrncfNA1wRMl9tBqH3n1468h91BonSZxH788xjncfjfONQ0GO46xl40ig49gKxk08HGdllHUKbW5DXHVW63jHAfw3WJdyG9S9mEd0G5izzDy989yFCByzL8yrZndBAM8ZDFxwFwD+BSycuoyzfFITJa5CxOo/DZSBvJsQAo5eGxAMnLkJIv0c68LI0U2g7fPBzK1uovOaYGZ2OImzfjnYOToIcdyvhqGZdw+cf2WwdOhxCwKx2xlh6ph3C8SoO1wFY7W6hROuZiqsHTKHMPEWzjIK9o55Z1D5F2dJYfG0YiRx0K3+E2DzrlVGGhzHzU1AGayybRWZT8TCyt1BsPiBP+RcAM1HoKceNueFtpv5ez7BTvM7m+e3ecMB2GXkh7WZUJn1YX/1hC0+xNYTNv/M8JbDyXOWmKzf6axbPeIGJ+0C20+a8GENRwHXtCkQTIcnpGw4AZ+qDwJtt+lahgP/BQDC+NzScke2QoTxhbXa7bbwVwOE9Ynpf8xs8S/DEW5ttl8NV3jIBkZba09n0Le5xajyvnCHEywm/Dg4xEPHGwwTjncJfYcZ7MLfGxCdAdYz2PcBQLjDBfY6vB1ucRN7HQnHOHOutfI7OwaV2601fbljQH6xtTaHayyPsNZI18BCt7HyN+4aUJporOk9zoGdxprsnYNkrJVwDzD2YvfQVjHWAoiOIZSMVYZzvOZOY83vo+gWvoQ31rqTSbjFvWDsO9pkLtxisq21zjV/A8fw77+EtUrHjHQMBybWwu0sdQuNPwHmXu/zuYWfBnuHO293CbseaDDseGaHoB8Ji0/Zl+7gXuaBshdOnuwGBO71dUEPix8SXYACCn+DwcPkI7d3Amz8Nst7KpIshu36XEDLqSpTIMBknLILIOuFi45pCshISQZTRz1A4536Lkb0dUVIAO0FojCvBOOPPmj/So9PJEj2IkIWz3mETNd18OR8Ro8kABYTUcxXepsFmW10w+RMKXzmQdoLAhEa6i90nctAo/23OePHKkZJwcPoyur8xN7r9JDJjl536UFdVBKjRNFmIeTp49RZd5carPBt5q/XTigKIAkPgPYC81TW1rXtLLCaEftDzEFEzLu+6RtEz0qgRAYJNmeIARHxOrsL9a2BrEb6P03TfOrZmkuw9CUOPHyHplQlwiOAnqDREEIoBsxj5XY23qEjC9WBL1Tqu9Mim5o6fGnivLOmU5rP2ljsYnGd4xrmtuYKYz5snHk4UnhEn4oSQaMBIWQxxGYpmzByi9YhS/RpqVQp3WB9d9u5EFmfgr1t0S8oKYkxY75h7kEbTFqQCzQf+O9nXqTOF9OknHowKMCTshoQ2LGg4osNR404ZM9WcYgQq6Qt3fPb0TvvrJ31jbX1PmkGMhBKk5hvUuYZik0rx08auz+Hbv52LnrNB61oT7NsPvKICtELgQLtRpCdScbytLE7n9haDkOAvAIrXWddUt+d1dZ29la6ulhRmiiEkjwi0tgBnyDGYlbMmibf+JrTF/SfOFQQAWjqDa7eNnLTCzcpSQBQDAICqspuIRDNSQhJw5SjNj50cl15sGuZ2N05vrurZd3O5vpCKS3FtJSGVPIhsuCpEMVI71H0REa/vFzXtMkp4+tCpQ2LAciTrPZE4jJ2fb/jWjvW3wIlJT56haCEZCAomJ6SL8mn+Y6e1qbDL7LOPmFwKrStGje1pba51au7vqu3lHlfoJQgEVKQiQCSgQBFhJSRdcXol42NmxwUu9puflpMQ09HQLXP3lUH3OTYpTOWL2ydiHz0PgQfFHwIQSBhfcJ7AVlTU+zpm73nyBllQOwvgf0SPVlFbG5s0apzzWpM82lLI1Kfdnmx4n3wCUKaKMiDKSQSCgCjQlYhs0zMKybM4pTlCxeUO/ZfPrahr1oTUZqzWzJ8z2loRpr0BJZCohAjk6K8SIgyX5L4hFlW7ikWW+cu3WCbmQuIgaykgt5znbW3tNftdPuk1IiiUiWFUkJfkphP5OW9EgAiWPII8IFeIWRU8IEh8yEUYkxCCB0q5uvmhp7hG42vzphe9AIj9pzRIJEhpmQSQ5APEEkAQRCsr0QAGfPFcsx3NOSnHLdynzWbeorljCnzvcmypnIWensTnWuvMfMqjfNrY1Kruqw3ifKlitIKA5QIISSQ914pRDIoFUCJABkDAIaIQDB6REZfDswWlGNxh8/YUI1NXbv2+Nm+Da1dzFLQhwBChGcAQQguUIACA/P5PGKxI6sLHa1Ni0PrNvmQlWoLnYdlvS1148Zl885VXyqz0FtK5DPv0+iTJE2QBEoeBDyZenlBhA/wpA+gB6GMFBEDCUSGEH2IMct8T7kuX/rfJ1Zb465/zJ4bqz5mKIVMQYSAJCMRSAGES2SIMTDEmClk9HULpjRk+WyZZ6lOnaV8l9IEQkSpklS8EhFIPSjQewki6IXgRcADAjxRlYBCEAOBkAGMjHlRMR+YFdjawclXdlD1IwKVRaMO2nhxQgSirSiBZELFQAUSAL1TQAghECFGhcC8GMsx0heLvuJTJEx8pAIT+ZL3qJp4MQhMPACJ9BIlUgIlCKBEEgDBEBQJBIbI4EMMGVgusK6u1HPk3tUPUJqzW2nCwq4sS4peIREDAFKBEBU9SMExBpJiDD4gZCBi9AwRUUCSBCkICEjkBXlA8J4BgATJkxIADxASIUoAKJICAQYGgkSMCEmIzEIgYr4n65j8kaqf5mu+Cxx2WLGAhCxKaV4AgyASCIAoOEgSACkyikTI5IkIhJD4KAVIEUpEoYoEBQoS5QERkEAJVSmBAiiCAEgEUiGIEQEMiJHIx9DBfMMG5VitpLXr/reWkbssqPcxEuwNIU8QYgBIiaRAOQiAEAEFCiSAkGeQRAhg9CAk5SXvPRAAJQKiF+ABSCBEeAGABJGAIEDwkAch0XtCRATSCA+Us+aw58dYE6weKl1jjphznS3NiZCmqWfifZp4nxdIiAQoVBWcJkUQnswDlEgvMEIgPKOkBCIFeokU+il5wIMCAIECAAEQBBESPD2ClwhBiQ8hJZUy6yyut+NFmoa4tDDumruar3zDzraIUJJPK4lnIqWpRIIBFJxrAKEAiSIoBkEB8JAISBRAiYQACMLA74cECPBeHp6UmCQ+lpAg6/vx200bkgr1S+aVbmfdWbVdzcGrkiSS92mCmChJvCgGwckSAEV4UiAQvIiqQlUBFEAIVYl+s7+4GlUpCYIIwQtkApCJT7ry5Z7lw48/dOyQsaxQOOsdze/s6v77hUqX971U4tOEiSAPD3lPAILrJQQQAggRIiBQGAJJgl6C9z6KQPCJVO6oiz2zDzmkZzAQq5RQrNLWWXsLOxV0romlUptSqM1XlHoBXvKCIEAQ4ZQp9JPCEK4EXt5L9KxkPeVQ7mi9yMmbdJQHFYC023efa1VHW2etb563V0upUqJPE8gnFZ94LxHykogqNZryQOKF1MdixhDqWDd7kx1mHodKfjUkFZK0t4GMvcUUnfWNXXHcrLN293Y3slBhQKlUUqLgU0ny3ksegCgINZdcDQoS4OEVQoiKsS76uuLkQ8dmszt8ubwsW945P6RL2jrLoam1OaQdq+Y3d87vaisEMOmq+MQLvpDAk4CXlACCKNSkUgBEEowxELEjK9Yt6Ovp6CmVsoIyFktJqTdpylfy+d7OlG2NvpR0Cd5DPvWA94AAQoKEqjUr/ZRIIASAzGK5o4U9MY3lgEgWUgZm+aw79QlAIklQkigKqQAP0IOEAPSr5lWoSgAEyBASkggA4RFBJDEg9YkIIQjwAggoAYWaZUIUAZCeQQAFAgkDfJA8QEAUAYAe/aT6h6rhAQWAACBQ6DchBk/AY5j/h/l/mP+H+X+Y/4f5f5j/h/l/mP+H+f+9fgsAVlA4IBBXAAAQRwGdASoAAgACPj0cjESiIaESCQU4IAPEs7dwue8gZJVwBeHQ93AvjH+xusukzW81mX3zsp5Z+x/yfO45384Y/v8Lva+f/7PnFe+d9r/l+rn+peoR/bfQd/6PW3+8vqY/dn1tvTF/h/UA/vnp5ert6IHnK+sx/gN//4JP/JfkB+oHzM+X/wf+x8P/KJ7x/hP3W/xPzL/ouY/sJ/3vRr7Ofr/8R6F/8f/KePfxh/xP777Av5h/P/9j+bPvgfU9x3rf+k/8H+r9gj2k+uf7//Fflj8eX1Hmr/H/6P/o+4F+uH/E8tLwYfyP/A/bj4Av6B/ef+p/kfzU+Sr/u/1/+r/cv3JfTf/l/zn+s+Q7+c/3P/o/4r2yP/r7nf3M/9nupfsP/8iU96s+O+ZqTor1ejKgt1Z8d8zUnRXq9GVBbqtxdXgkdkXLQCp9KyegFT6Vk9AKnyI2qz475mpOivV6MqC3Vnx3zNSdFer0ZUFuq1xIqDJiRUGTEioMmJFQZMSLZPpWT0AqfSsj0McFKa9hYAs/KHqWpkSqHpRIePNdWFhYWFhYWFhYWJsnZAiGAFT6MAdn0e2Ea/wrfjdGHt/I0WcrnY6xkadM5EtfH2l2jQgHUG5o/qvpWfszBj2F4zurwSOw+DKqH6ICY9WxMjz6Fp/nlxg7K6WT650/kwprkuMXemFAKUN6TTnXqhPpmPxU+lZPP8Ihu16MqC1zdshgAsLMP2ywY4GzYkcIABsKr0RP3U6gngtY+XbGv5+oIYWkh5ZWoJTsbqPs72cFOAZRTeDbqz475l91KXDdr0ZK+/QD42Tn8l29jbrJ2WUKSJm+h3w401PdusHBNsiBlXDWrHsUcpzKlGVJdPMi3/+6BDuBSBQ0qmBkcKxUyusthfS+KNMiYeStBrKtju2b14JHYg5UHnCGFpgbmD2urtEPL7ChxYXGAmLQxSBDVBIAz6K/dHXR/GHjvrWPzoxEUtLCRuExMfF205ctvKEQCjvsJrqo8MNyO2QA4uqJ0hpT3c4j7G+to2bNfBv1gjCLV6Q26s9WQEQv57swiyC/lK4oMPgoG4tVdJ4xsaT+7shEBA0zB06IgV5ShGsbEFkhNVWGfHgw0vKrvzo5QsOWLDQDc4rdFtYPYkCegw7Hb1iLhCu9b9JTWXemohwi5fdHMa45DfAks/1u8xagwLdDCr+ofL5cVZ8c7k+lZHGqaKneRBWLYRtzFyGf1I928iMtvOo+iuLJMU4KL7wNqSko+acvhh0xP4WR98N2OSzanLGzAe9bvNUH5uIpYzN93v56GXCz7iDKiJWx1VBsmgNIfw6EnAB2YYhbInhpPGWvIDIgmLp/G2/p5W+vA+q6p93exG25B/KWocOZmIz+AfQjbkjA4lPppBEAplmEMvctN6ct1D4XW9/lg/N+Xi4h96qRknnvrF2DYTVQRDPCSHGtbs+3Ny57i073oejW8WXZwT8i8c+QBscG9nlDKuNsr0ZJ9Xq3i1lTHEY/dSA53gm5Gy/c0QLgLwGmQM5QjNso4HvlQU7JgjFaO/YgoRZ2alk7a6dBlYm+Arl+aJySwQw4LpiCmvs9k8PYJ7MvesGe5ISc5tHFT/0gA7ZmugNkECFe92f9E6C0fHU2bZOPgJAYZxPhrvZgVaabpe/7NRqi4mohbMdikAiM5UjNpwTl5qveldp72Vaw41lheXbCszXoAFA35je5zaHcTbxmHsL80KuoQJc1VmCBxs2SnQTDBjxzjkBYSfhE207y2Px7wki/zJdqq6ieEvgZY4QmaupCPhY1PRlQSIBtYfu8T4fUd5bpKoH5l3sJNGfqS0LneWwvlrvWgZMtWXul8yIFRcbPSSS2Nc1QCs6yOX0895HfuC/XgVAb0dVouSCOE75xLDiK5PyJmw3oi1HMMUjCXQVFzBVrwPLx3zIQt5Ms+wCEfaqDmCTiU6dbo+wYv+nj17AwwTcSYgjoPodiCFdlQkLhOT2jQJ5lZSXgZWe3sGu5RLHxgOxjHh71Sbw+O8UQ/MGgLGXtx2JWOg9OvAjr2XgFPc1N0SQeO8K7QQGXAiCFt1Z1mlinz4kcyvFTGMSWq5WKQkuJg6e4euAfJJxjVydWQ1hPTtXrQhotgFr7CAxqdn4+EorPbG2Sp1c1OVfp1CikSWjf9eDEV+Py06FY/c62qD2E4+VJ2uuZDSA7x/emuDzgOpXUJL9p9mADvClLiukxFF4XWHKga3rFASfRj7DL3EnjAnJOXZalmSXTvlIgKH7sGlczM0pPT8oEckQcAvWbtn5TsJchmvJXL7hYhWy9w88228TaMjqnwfjyauSwy09EHyfBaF88IRAviud9xfaK4/HfM1GrS4bpnIEFufuwHrxy2KX+kBg3ZQ2DOkUaZgdxDdObQNX1vF8dkQquxow/15OnOkZJOEiypQi+80X//5spoOgOSfH8i96bSw+SsUKT3see69Rt4FLwKhixrTqI7lO5Tr+fMO6ylt14JHT9nyX7P1x3o2p7JAWyLqJx3OsngEJ+BZwb9VyguoKZ3Km+1gCn0+BRisybDRZal5kDsvL+TAxUVvDfVHEsXg+pHdd7wiMQL7Sg+9f7wSZW8avx/w87mNIkZTP1R4vJ3Edr0ZSGa/OyGDEXSZCwE70z5qalLixd2tTfY2Gx5r88tiCiH4vc3DLFy0LRMPTTrMSXF+LGJnE1dY4jPO2jTifo8SWaJMyXDavmqi63bIWUUSYCZbV9V6YA3JgoX3MeGxQ01IFxO4kv2qk5P/475kFBNvM1AGmTBsJt2hXj7L/173wd1dyvjGV49zn24+lNDh78Vn1SrjeXq1Eq+8qkk4Gm7Sf7hXlLOFpt1242tYDhlZQrvWTezIVVmV/+sV8dw1mdBVq6AhnlI+HhHtL1ejKgtwHyAqIqF2Syo83g+DKkeDx1/AUUKX8sYocR/v1OcR1eZ5nkaTpUdtRD7sT3KPfPiiwI9un4Y9f5pjBBibUDAjt081nLxf3ymFKke2WvvoSzOl5znyF7pEkMWoL2b+X3IHhSG3Vnx3w2gMt3NQionulymVuXMV1W+JQ0pU177hjg1vhb/AH/AhvOCojQjZN+9lamfUoi9uJoGMzERdlJaeu830sf1l6ckPFVNRLmeIaOqLN7CHCi4TUbyjsqKxFAQ+h1Bh/v917NSdFerukloBUMCBMcWWqL27im+TmareX+TsyY5oMJv86njn0REoPWTAxd3Q6JzfkZawWSAKmmjG38l4H/qWui34/aQKyniQySE5EYh/pMLf/49adiO16MqCSg7tejJv4JeoPJT1VyzdBOm58cHypJ2E5pKRjypMVY1Yhq5gk7WO3tGqKN659qQtPkv2qjPnjKiy8SD+vlIuB7uVbxAD9fPn28u3raqNMgRDACp9KyegFT6Vk9AKn0rJ5/eXX3F9evuL69fcX16+4vr19xfXr7i+uuQW6s+O+ZqTor1ejKgt1Z8d8zUnRXq9GVBbgPkBU+lZPQCp9KyegFT6Vk9AKn0SgA/vojHxIYIAAALCYAAAgW4jWLAyAAAADG4HG0PEAyqcG/iAZVODfxAMqnBv4gGVTg38QDKqQqNVOzzMFc2MnRgggqz7SAo31vj6XURXVOEr5bYsW/VkJeX/xxi/zgCdjrRwwWBWS4Km2R/kFnMw9VP/AAzHhcWCKPXISwpBCs9RIqk8N7cSAr2cR7xC3EKFbChEs6Zo1LdEREJjLhwPzt5fU9zDF/0SldeLUXbNm0vUWqbrPRPgUq11FLbloGz1he/ykvEUVjZU+9O6K7zCrhYm2GcCWr68S37LFldXPpMmpsbmGp+SxAAAAAA8a62f/tJ0F+joc5eSfquIvF9g3NpTtb/apHqCymtt85rVYUQgSRAc+9kcpZ6ErC3bhwKTgffZcyttU2eXWZHsIdNigqsCwQM4bbsn0Lr9FZQm+rE7hfA++0moZjoemn8vFQK+OIqH8S7XKopK9xdTn700yaHEISVLYQt2o4/ZUEclPwarktzdDo6qrFHmcU9isrMe9lDM7XxovGjwyg2FC+aU+b/R56+McjN4JlpGWPZzqV8/SgRnwfVE9Zhsy5O1aMY+QBtc8fu4EfPZKPXuimBr66Fxkdwn6BcfhqhQ0OzlP/UnU4E19Tv/KEYueeWTorLuikBEAkL7BByx6mzajGKU2a9VihMIw7cx/qCTWLf73KwpROaEdpPZfSt12Y2OeEEw2IaIT2ew5mme6979W950TVVLoerzifd2h+0HV4eyTZ7jDmQU6keJBige2g6lfj+ODwj6q8Y9CDimkdS7R6GHTQDtz0xKd66g93pHRjjNExT/32chq8hNdEbqPzktsaqu+Hl+DRVxIGOOGst83l78CaqCf+PLHWF1rwHli1Ia34hlyipo5ZHGwKxzbAqddU6OSCPd4BasXsj1T1YPfFKpriecvY4m57D4VsinDka63MNsh5ph3M7LGLaNHaLiHff8ZTgdmkR0sFdShu9GBIPTtpKjPU0fJQGLcVrlC6auc3fpy4VL4z7MfSCa6YMBh4X6ynzvAHZg+MyF/LnHqmIJz4U1dcSkZx8CBvjOhfB3a1hz590XJuwIe2+/mqRPqxUeS1DAAJSaLQaMngzeal0ANGq+kTLq15/ebRp3GYSCswTQrAJpDx/+WG5pS2Bp2ZW89tXBxHKOk1SbNQirxs+fUIncmpzP8j0z0z0Zh6hq03LPM+VGSOBchLnOixLgbxMK+8IEhxHhFd1ceotQ3LjMmKnLcA+vp7ByNzL6xKa7bNxPzZepdpxPXL/Bh04Xc/LKX2ur4DtF2vhmXhsuTqvgmKwyw8KmeO1gk3J3YZ2KJl6nlqMp6ePZf0OyPgtoervB0P5u4aki96ueloA0iK3QrGBRiSypVHf8RIc/c/wpAlQs4dEZq6ddZRaqDCoR3SUJ9T1uEXBLpMW/vAyF7Q0da6wbjCz7tmDSWytvIlUGRDa8TAjraK90WJDTSzeU3ZP8qqvIcZ39XAeOK8vzl3IMtpJ68v2ZZzlU3U2R0y9pf9Xq9pTd4ldqf05OnriyjMPd2xynH34S/XGNtY8hEU7cVRzHMcxzHQ3WUcwJjD/15D8bGKpR/CEcCwEDCll9hHrwUkpHQWNgBeLKHWiz7ZDT9GaE+YBApeDP+hftpQmSNroNd+0H5HrZRWO+iHoj8w4IM37wBOAIV98LXYmLmtuw5BxDi5o/KyAnqHiDbZRIAXM+IH6zZLZMPbJ1uELoTVwZ4bWc6nWcKf+8i/XO5PiSh1ptoOqvJGIxKuOno8RL/xO4NLwWatF2juSauKrtHg3CVxVkFQtTY1lP1xnD5HFaTeaUetJatQIVeoNtQWTSYfvnJjjnvqbVnQ+efA618jz+OWM1MigCAVHtoV07ZR0LsGRAS0aEjuItBZZCoX5jnJQwFHiGSgiwNlHRZ4EHPoN6x596wp+TijXzrZr/lRAqZu+d055HlaOukSkjlI5UfUQdsvbe5oVkua6iNP7hgvoHbtu2OaOOZEBsOnkvIVQdp6szPwqd+oUjfRyGEgWROGG/2RTnSX7LSg9zEsQ0yvokZSmYs4c7KBiDW86Y+SL4capzVKv4CZomK5xiJYj55dUxQNOINm67p2y1FUD2IM+/7sV81zz3OHnwkliMb7IXWtTTleKZAEA8+JEqEhIbg24dE7mSzhlxNLFUqSKextZO+f2ZEgmkRX3BqonnzdretlK1EY/51aiMCmruHUbyiwO+NU046P9pEmjyJOCWkcu7vD32kZXPveW8L58D+EFdXkSR7P7TS9bNfR7ZES15vXld6PXRtWiWE164pJ/lDTq4i8OWZKC5J/vTmQ02fgNmuIdoNXukl91R2qtQPKpHcSe5jZgOz6MCBrdVLv2XXPeNIBxkjEWo/wBd8Qags5ZLQAAIIbrL+AAdLY8zEvv+P8ZRoriG1VwunjcIwJtA+VGTpVjVD/Mg0RXKtimujUulW7J7CbzlrOq9MGmWOjlr8SXtN5haahS+2B048NHALoyABrQ/yPcDBVb3ETQcJ2X6YeFzcpquszbVVzPD9/UlxzeiatfBqi6lRLF8bxgcNyxB3okwJnQORZX+PxciHMTrAVXeUXI9mOqYGlEcQy2fcLUYnMqUYbKhLt3sK1JjobyuNVaJ5I86v6dX+KGeQh3A5NLX4VhxVM8KuelWo1PZxeACfcdPrXwsoiJ5AlHBcqb2ArreXn4dJBqF2pZz6Pv0AGXVILbGrwO+8petpFjGruwt0mcrdlGdxrCWGsDSTXB5YV5fDn7E8lhNQx/yXQIzSVO0MkN5ZEFFslfUthsP8Pv4wKmmOyvPMjNztmAdsnn9AdpfTkmO6p+vpInRDRhcLlBUehW8k4BjaKPb+2INoYV4iBOCJQ1hc5hpaVSzhT7VjhTMxqLD2ZtQYrmBbYETsv+MaibYi+BUFL1EZ27IMcC3Y60QIAHODE8uTq2imcCu+IIZ8Aw9AW9wcpvWf4gADq8hPSDdTyYCLj+Y6yQd3qdKOhJTl2DCAlalDEo73bZUr1BWtSPBCll0hITNiyN5xQnEUivZfCYA2oyqCodY4VDeBVY7zyYO9MRo7DFLtWuaCJ6kxJe6/Pnn+HRC4JQolfDyJlUC8eF1VYRvEykVt7vMwos2W6jS9UGyo0Unxh5/SxmFa5clZqXrdZwiHASuGvggZAlh6a6tscf+Tz/8A+6Xs0zK2Pc3Taz2XLuMZjmSSwTEVvlCNFDfpm7nxoRx/E5TqwT9MqakxofjKBnV5b/8aSSrqPNB4tR+0jvXOj3sj1OLIGiPnWFwRL9xer5bnF389c2TaGdeqMCVeXQ9DmOyqJjtMbyaKzRXQE/jp6CLqfORIo71hLr7AVUMXbW4z/CtCV3dPP4Iv4wyyqtz7iONz1x9erWTztItWS46JzWPx1o4N3KFPeVDs9IyYQXS+rOkpzDY8Ym7o8eWM3h9w+hyA8BT4cUZgsy1f3YJuD7UZRlj9BotR4oLjC04JDiFSDK2hApw4rzjSQYDLkBfJUTEYw/NMT81l3inUq7lrM+LtAArJej35sIGYI/ZmVRjJr8ysQWfVDuo4QznMlyxtIlprzCncC15AhyNElzl/I9lvcK0JPGKzrHl8Qwlxr7LCHLE5+aqIPmJOR8FnCcCJqVRtpDoqNbRLwf+t2y9GNez04Lrcx6FfyXDwYmsPAH8v9cI1muoJhSnVJF3VWnF7IQeGwPV85PLg7Gwh7caI00NkLd9/aKdxolQGLK5VsMm2EuulhihFje+j3W7Q/RIg3EZTPe6UbDAq2pnk8VVCedbqr2A0+JlDhQ/6FU8T2tCDS6KnP5UjvGe1omy7AV7UH+RyErLX3ZRQehwRNY4FsO94knGV+zeNDRYbOcb2Xsp2s1Dg1r+ZAFByl1StqX6Vq5cKwGs6y2rcIOKLVGSDzD12S00QUKwS8YOgo8SUhgndNFRZUECHy9473Ej71HKC7C6odijuY6mT2dl96c2E/351I+MpNtjAbgysUWnGhyid8Z+CnNyOl8pX+sLcCu4qsQ35LKBDBhJy+IzJSoA48TT2X0HBadafsoS1oDPIyTbQsus/ORfmzCx14sn9gvba4yAk3fNd0NNyJs+TMF6kKHl2dRDVsGzFZFjZPX1uETdEN9CK1BNJah/L9nOZT9YWxyULtpRWyx39ZGaAZQ9cVH0l044AHW3iveIyVdywmSlW7jsdG5LwtpNhdi/cI0DbUFXKf7f8dp0ZrzhAyF6BALwdu5R/XyEknV7XnW27T/fxEKXeSLMvvWI6TkGpBZwf61UgJh/zcU2/GwPHEASphEXkSRuE0EBh9YxzHcAlnuz2GoiEP/mJnHUzTlRqWc3jCBKo75KI31WdbH6DzL31wubzSpuwmDBg7EhTk5lMSy0IpHI4ui14vtOZkGeFIn/uz2ObQtpdbcXM7fBVRqsw/k3OSf0KdNtn8sp/I9a1WaLA1iL9KUxxp+HKK2cZVk/GnjVA0Isy+iYr21g4hA+HsfBt1yH+O8wb+2kY2VxGGfTPGvfqjWlO2a7z2fNIOxDAs9SzcacKKwIMkaPkYStIoYHXBNFmvcME6cPNzfjeaUIVDRAO3gdn9a7TJLU1cts3KFCh6JdxzDLlAHf07RMsRxNhudrlWvtgjyKzQOe5whuigFA7FdSh3qTv4rW1Kf7M2wHhYK8ldqseCteVbOyCfjfbPtFa7vvten8aQe+UVN/nKP0WMNOjCMVeK7bZuf6XUT0/iY6nCkQVEgtg29AZ7Dg6QDCAcS9I5RSlQNFLt7jTjWPnPAG1mtyM8OeZDJBToh43Yw9zQqWU0aoQFReFgAa+34DBeJzTK6rYd6HpFO99jpVfEROIAnmK6xJRgE5s1XKVnz41w3QHfvygNDJRCH20qdQHhPnGB9ycqQigMMdzXbPXFHqDDLvi3YXZA5QxYgDCgMZYxzLt+z34WSfevqcrPu9D68tnpPtQb15sFveqqTp9XRz0Ht8iWR5rI4JludgAV3FChLo4ou7eo4NpT2oz6MkJFuofkorwT0B3Ts+6OhU6KxT+gBQ/bOK3UD9pMSF+18W8YXc7MSm34G5jb4Rd87aBEUm1/3djGHPo8bbQn3HR3x1OrXPt6WP2AKtAD0zeMtE5FVSWSc5iYm8Zcuf9SN7XYV+f2LSRr16Dp0CfwFtedUEhZ1ef6C15nHh50pVj64aUkMCpP690X2nTymLQbfBVEw/k4NdA1rNRTLpNkTRKXBbNjBJ/BbGmSZALiDL9sOmDayHA3U+RvxEQrdy+zBDWKPDubVoxV6Df5XoUIcFz3LqMX+mcQEOZHpSe6C2eVpOdN2vDZ5BVzNNjmKqSMSvwREYt1+pkrlzVm8QacKXP7DB9MwXMFtFLiZbIJsn32lMeV0lKKVc5G4UTYGA/iDGmXE651UZRt6Q0l9Dg8OI4WIcRj+/yonn6xvi5OI8yiC44B7UNebIbpK/dZpW3zKIOrvPc+5SP9gODt+bs1W2adCSLYZHIQkIUXI1m0HCJmDkppVenmwIcqk13/0g+/FIOgY4i9Ca7zoYU85p10WtSQ2kBq/YsaYogeBRfjQ5ZQco+Gt0CQnmGI0K1VCmNpfxJO6QtsiknFOX9aDS6nVxv3Ag1DQ6zHVlnHauA3BEaspXDYWTA8cuA7GAGKQN6Fic6QM9ib5lsuAdVi312vgJBh0XDKAKdzUeKq65xcO+lCil1O0weBQ5Ys8w2hjlNy5oFjAX/XZ/fedbu1Nc264VPZrn1fGnC7y+V6yqruNpuN5QvGdM3qBizDp6CCqSbcr6/bS/a3SMIbWpQpjMFO4UotNEWi+1mylOfVA5LWwnea4AIhjZsC3d4C23CR2enpJaGVObEnglgGLWBQRMxDL/yG9/2nOuB6oRjOebjiaKpq8N4JlFxOkjfsNF28T3D7OpdQUkHFjK5HXbJXM1BAd64vs9hCsq1S8uXfuDHI4+TjSQ5sHI8YChIJ88bP5NKIOlU+0DaNV38Z/rTqFm7Aqiv+L3Kd8fCJDITNdFG78Av4I65SAZRIPQ5JXhGSHRD7HIQfpseEPOyRfRjYXJMX0KLSXKBP/5I+QxUv/7JQtwrcUqeKNO6j2Ln2bF/wuu4arte8oPbQOwDgP2daakZ7vJ8mdyQChl4f9wUK+VHezI/hdSn64Kn0HNQOYNtBVf+MIRuuflNZ+mZSilu0DHBBiEOHkdu6uOBgTy1tgguuPnM0W/lXI/oqP0nmBcl93jrPG0nNPpm7dDOOeT8r/bah2D9d/EOc6YgPaSOrVCT7jSTJvfliUTZOF6aT9djFFRK+p1rad62KYR401PsRgBKR6bq/P7e8xStjWFKqlBrh0/r3IS6azPT8irEF0YfPA1HjLokvN7iENp36ZnwCExUgJSowuR6sDR6YZ5RhL2HFbLeQt0mJz25JTUAyA4hMVBBZ/fMfzgiWB3OCIZzIfOMab9W+iQrLS43I/NTbbIlAZM1+70bZ1+PzOwjiK8jilHWXtAIi1RYZkmOmYxnTaEXLmy7y6ar1vuDEUnkRQbDRYMRimGroQFuQmHFd1HhOoKiXyNt/Fe+VuRns5FmqZ5CUokqJj0ACwvLAi6AAVlBDxejongcK/kb5l55DHzKhBbQ4nWjhMmUzSgmJ4hRilfuvtyTL9HP4h4SzaLN2CNIpd1zRUGstkohvpM52CKmtjhqUSKjaZm2a61X8L4kjEaqydvgeLqv1xdtfbZpbU1M4FytxmxFAAOfVyfK/WHs3lqB2XOievLR7mewJ7ZVljItz4rBraBnNH2iAoy2pYAx2xhpWfdtIEcPxbexAEa7iJ4l2ZOYhuVjOl9zy6mOFZ1lupn/+o0ezvOm9/EAXt5+LXTdHiGFtRAEBlark52B264MB0N4dVSoQEPnTsOGuw+OBKETocSAaygN53neaGSl67s9luvrQ9vLrgaOvrgJY8EAdOV8ULh7+MOPbVSSY2kC8t7OWKecisx+gUwMBrbAhprfOKvMBxBnVrL1usuGw/HVqAw0Hja2EkQZ1IKpZxGyCzfAsmvGZ/DVd0U16caERHnt+gybz5VzIejTlSybBDO/YoSyTHZacNQCZdiezRplTVwb+Mx/JN3Xd0+dYPNRJ9fR4jx51SKlOV3a4LNnz5CAba3QyfaJYCv+BGPnjnFdJ/FYAZFtX34s3F5c/QSI6KihOhzM/1xyN8/ygxhNgnbRX7FTsjdOdJn9SqkpSCHdRWEnMo/bZ9XF7M5Gd3AmmO8rgNqh6EA7cgkQBl6Ufq0XKgBjfMrk7yTQ75Cn94XvEeyvj3TyrauZOJY2f8C65Pv10VBLLSqhFb1Q/kqRy/UYPIh6jcEvYY+SHrmPJ6tIKEUoTMik1vQI4ag014qdXVbZEmkYno0XEhe+mVjiSd1shrKmTnc5OdZDIXFmdmrQ8gt75CJSTRRfH6o+dpZbBU8YKk71ONf3Q7TrTsJYUgObLeU2Ah+tg16TN0X70bTCi1OufB07LivWPCcvhgkMSPrXl2a5aSeYTSxYCCo31pKmp/+V0tj1njhrxyp/8SeOSYi/te0jK2TQdk+K3+dQDYcX6ftKfkVrodMvHG1Di08rJ+JhFwnx8i/L+8DjPVG4mcV/EzKLqh5xk1Lt1pENWwBIiTFq1Ht1pxofJWkWZ/c4kTvwQj789w1yqP8toJGG3ptDs+IO1rrZWefmbo+X6U6GYJRPhFVi9PmlTl6tVxKy1QCP/CqnEMqn1Yrjy5O5+T6llU3guKX9x3WD04iIRqVTm8milNucF77fQ4GsN2+JrbOvOF9/d9jRR5hAnKwotw9z9yEymVr0k199yXLaIH7t7g88VVP8WvvChv+0tZm4Xdphpc8CIBPxsmBlyLOjWmqXlg/lMnEgFdMfX3+AJCmPpL72tWEfrAfv5gvSP0DyfgP1RkN9uhui7DN2/N+/tysQ71xhFT28r5kRDr9ZFIXbXRUsuuRdthcVZ00GfXZhniAtT2iteA8rxxJeg654C7lNwFeUv3QQqZkrr0nEe9m4SLd89iGsbwa1+n0wbXIkrdA035A5KKZ+azpbxqDdDmfZRjtYaThzLc7sB3H993xAgDFxN3lRFJXHnLBWHs1xUxQebQKvPTFcHvzwy0qaVoteimc68ZVKntcxTYp7oobfsN/P+FEhxfllBcbByTWXT6pzsVCxrDQeswdshwSpnJh/B/cMQ/9Jzngla3fffsGDooDvEtLoPtzq+Tl/9AcEcpDFBjP2ew6wX+ihArrVW6H8ou4xwyLWkDOdOeSCBLgO5fkbBLygBJqz6Tn+3940Vez4uTcptlZ3Mgn31bBr3Q1NcDw656i0SPob90ll66xYi07Lj7mlp43zFDOXcyyll99tKAQWpZNs8+ypMMtnNWWnVmPAEv4Hv38zaDjqwVgJUI5Zneif2Qn0n//Xr7oRe7qdzgQaSGMmS4teFhXWmsHM4dX6uUQ/WEFLZ8Er+ByqdF7rA/jvULB3H4lXApAi7CbEYb1RpiYfi54uXADndgzTHFH9/+Gneg/4p6EyUfaTrGMKv9nqGbF0bhysYLZCYglNXq4VryN8BDl9mGu08z9YvxLZnZxVmKW62fIjbNTsEp9fFHiTxyt+LY/FnN3zvxyni7+Fb/uynJpv39k/KEKZnqceYA4TTKr/uGJ5kAhzlvcoNU8qCin1XRqmjEGZX91RHhFwQq3c981RlL0I/dOhoBVvaCPUa+V9s0DBlNSrdXqPriB0ZvGNoovnsz8PPBmFT+ZlNuGgMCh8QjrcV6XlxbWvTHlr47ha+Ejw+e0cd0czGu1AWzc1nZwP70HA8qv5drsOZbL8VVUX4xE6TgmHbPo+k3sREQTrvbX5DGgCPr/qbH8PIrd8PO2GB542fPRfXj4qiGd+Zsfez7RKA8A/dfe1M8rFIoxHxkdoUgIF3Y6gKzuwQFALrI5HV54xnE/SzPzgE+RU2OCRCLypIOhhU25qKzSnPa2lwX9jhMJydASm0ZGXXrCBynuucJ7WI3z/HhnrOYpLfmACP66Ldn799u/3kAEw4bcF7nFdbsTI29UvZ6xTC1kb3ttJ7UjfSCcuDIIh8munJoBDsXKq2OF3oFmHsT/YX1YMVEi2f7WtOx24bqZ/W9Bq/nV1ni/dnjpfUQVRyy6y+Qp84HABQhm2HkOU+oO6Q8XNcFY4oyUL3P8SRR6SHX3JBq4+8DLwvF9RYAXL/vutuiviUST5KXyI1fRsrI1tGD5/n7bu2QAfWIFYPSiq8hXLJZzRiAp/fbc1mCunMPDcVL8H2nOguFX/TIjAyFR53sMXwy4vZ2kIAcyHFbqGQhYi6/cCVYQV4s4wRi4mfI9fI/9bPuuni5JfJFBanNBb33hP6wqtmk76VvoE8nnUGvniR5XRCGDSvyP+UThjJqpshYUjMHLfVMju/gFN+xR9Iepd3gXHKNXHCNIDsW7iiCfXbV7IkLeyMtV+YXMfibeTkbivwD21Sje+ltPRrIRirQ2YiEieztwKeC/mN0eTyMbYoPuo57pXGnpfpYgdjGVMYaIJQsnF8IsiIJQtXaEXKAWOsFDbhEOwA4MwTEpsim3WwK9IUUl6MwG5b+cVylQQkErQb/i+kT5uAAEdJK3CoGnrlDCbkLBOm/MMzE6xFqeiD4dAv7mQS2BJoLNyr+bNP3cI/nOwl6CGi5E0Kpxz0vYAllPbe9DiF4LCdXBZzJDhLFwossb5YkS4BV7wwj4neJZZaaTz6tRAnB00Se/ju5siaK+yCBjy7VdEFKCPukKU+o78cF8QxNQNzXbWUeteSRv0pmO2OzEa27HZpw7G9XV6qrCm7sLFLuUZIwLtzyJn7Yuxu/R/3ytj806z93svP8DZ/0PCl1srdsrdynm+avHi7+lz7u9HP9BjbaHmYAGK33JahjwaDSLIaMDL88i0fx6mH/7UmZHgQ0EM5EI64ZU+5IYF4SDzTUd2XVcYveMVK1feXCdP1Vv1pHmYSvzDfDLrd/1dElzHWtB+QJ0nlJVCu3l3SSG4kaMjSAUqpN6kJBEMhXO47g1XTSv9//LbsnCGCmnYCN2CkL3LqzcLFIY/pLEJEVqNp8nba02KW1wu7CQfXJ9IQL7h8LvnYGhHcZ2MABMM6AGP5YuiB5lWReMYBBZqyB8FokuPnCSt/KO95wz95/6qiNOFYEFDfcdvQVYX4aeLe57P9eySZI2YzgKGytECUddMoZ+vsZOzwi/1suodMS6R5YnDfUxxQrOHauHpClS+VYzrt4susnQ9UYeLYmMnOgbc8vcd9ckOz6e7UAJVbyi/0pT2BiquseUKiEysGsObFH10GMSGcSvDzOmVDRbm+lZjnSG4eHGMlzL0GO5fxo18R4trAuUY/b1eehwCuPTwtbl8QepNxLWKUG7ITDirxN1DiAAnlsNfDoiron76oTUQraeXdObi11p66BXADNim+3HcyNim5kNF1r7izVeSo46GyoQBu3nXvbwKJHum8bhw2JsgtL9uL/vIbE+16upl5V7x4q3uMGHoeewCYIXd+aixiO1tlteNTXD44fCgMEbQxYpXKbcnrDgPYz4uSDob/sDWfIcaLvjg6X9TdFqWc1p+u2/B+ileKcgBiZk/9U3kM67G9B3flQoja6SINITp3ZmFODcr589LSBLMnAlQ7kDnVUXKQ/HoY5QwgG0fm9FDuXgXhyE4zoLEYJYC8asb3ZWLjfDeH9SxQjONMZP5Scmx/yWubHYaTQhD2rrSPevYfmlTtIPbwF7CUTW0cRyXEJ4NCkxfbCJL2IH1V38GzRPvVZt90IM6d+o1AXOQjIg/7tzgDyCGIyW2WPROL43PDDsy4D7IvYwaIvbap8fM8TvniTozx4Hu9u2QIQVjU+azuEWRHtM0+MT3R/LvNw4CjhdgFaaIz1NT5vgbiBkXox421cNMASplzN2IPNCDvCVbfDQyGoyvpbZeJUWSCo7Wof26U6KZj5W3U7xbekyufh99AzRT1FD1NLTfmxcBsTxA7CNEAnyzvIk8A4pn7Xp1tZ9IEDtXtCVMWkL0FMfXnCZDC38gZDUUqcRVeN7KiaWyPhkoyByfe9DAn8vEJLhjKE7AbAnhWS576EtzgdvpcZiysltUs5DQYcNyXmRwnD0M22hbc+6eNyB6yxLrtjH3P3e9XM2bfaqSj8CAhWwfYYsk9wvYh5ZRLpcx1F/xo3GltstNtDCFZ7h32SKT4ZLi60bxR4u6wXm9Mt54IicipKBwqClx/Vq12Nc+YrS/KqGAFghi4rxZyRcyXRGggV1Ov1geO+c1DWTDE848kT+ak+hUmCfi1lkGUR6fJxhBsevMeCgrlZJ+0To3l3vfzL4WM4rOuUBeUU738sJFg/SRyll5T33i5X8E2xgY4JQH//okf/LlJw5nr3VRhMouhjw5sDE3PFSo+yrGhbwKMGnIV8PYML/5Mbxlszp//trVKg4q1ts3peLCERFFKKc2F74SRbW+gKCk4Uo3LSe9DS2QPFwxhQqdUwn470Sn5UkTg/EJbZgRMfwVmnuE8fNXPc+mfX+kSKLYMSDBQyBDAKu5xRNaU5TlpB9NhNzOnCIl8R3mSJPEzUQwmu5otboQ0FHkQqWYyHVyWDJNBsqFUdUSjtml//SweAJOMjP3FkiPEa7ZNd8iL28cPefxnN2Vw+v/bx+YRT288oT0vSnzWhirVaWOqmWZSgiugfStx61SsY7mx8dfz5KKsJLHuWn6lGUlTADf7uMgxC0ZHrbirDYLMhp9zCQz+xE2g20obqLgxucgejqXGPppVqVUF8rHnIPugUiYTcW8WHM8Z3N9LzK7oUgraTeYS2uSU5Nt/BO9jDje3TK5sL9vZ3pEkY96m6gRYRKtE2EW6hmJkXielL/6RS44S5r3qqDB5J9f3pyz0ggQ+UinHDicyR/YZg+hx039erBglZFknOxVNi6Yc/KcdJZh4galbiwhyb4j0Gdp43c46zD6d/2ZsOWryUQ5CZ6o6Aiy8BPLWtwOfgJqxz0DIeqxv5/4NuVW1iu83kDhNacrm2McMdlqNVG8KW+KCBYDeWB2FYGYp425HG4EGZjMtJah/8AGHm2fe0Pd0AptGIdXUp4VXwdxwIempCsaEHixVMxGPt7BSp56TFrBeC9Ir3PXInBJhOtnz0aFKldBIW2TcVSt1V9ZUQJKqyMOnxLp7/DA2M3cDmfFYnzgB+U5Uq9k+XcWD3EuhOIlScgPVGiI+MErjkEsTIjLd1ller5cr+jBLkZMiletbFG91v61Q4m1wsANpkAgrWnsOGmS8Nt+Tv1F6p9QBdWVQEDI8qj57pT6ajssgQhkltqFfMuoyj13mqXnd6so2hEBDE+QEUcMnLpS4pvKaQpXxRTWwsHGd+UljBmEpE5sphtbW2TxOz/pI8JAkC/SEWlJMlfwa/l7B6fcN3saOlrfFv5AAWRzg24qHB8fNaKgEqyvPrsupZxXLsFISEF+HqDKQS2+uog04zVe2jUlPJGOcEifs7gvz7ca2REwEesEfFdmGD5dYU7TdsmJTFasmcJMGCuNg9s7PkbJNIjQ1LUithx3eW66fHEov8mvmT/nQR6H1J64qjy1UjLVYm5ymHlzMFClT+RwGyJg3JD4MchaLJaSQ9pVVD+C9zoYezR/BUyyB/LZejA2o4UwrR32Je1pvUckKchAqFVzUgD9c+GEPPzmNr8omCSjf7s14BuIsEBVHwasvr0GTHhB6Y7I50b0BPupn+w+GI+ZhA2MzMB1CL6PJWmt8gY5gS0MXxePHh90fcdwGaOk9pvU3aBDY2rm2P9iSali2QPUt9lLB/JVtd7I172omIth0HTTyq9l41x2pGLJXB+urf927fyo/75r0rUJX6BKiwNYbE1OS3z0qTisyr93NIhgqEOM4Yl/cdXtROFm+vIAJKuvYHW1pzBkiUZVKN0CS4ekTtQ+2PX0883znzbhV84xseXnRObaBkIsuZHnt8J3HbY9NmPWRStgVtpT3nqi8yW3c2RkMWCudsre4ixFpWvD6ctAHOMVWcCUvFg1yQxDmsC67YpyP3qz9AIB8RjvI3Hlaok838jnbVA72jKea3x4o14RRUtekNrkWIMGHfXyWgHxKRy1y9m/9LK0JwRlIUCHwgomwSM5HYjIneNWQiEDtd+g4iza7xH6fyTDaWLcd9dBjsOdounLQoAwGsrX7Cjw2TlYBi4vZ589ngak4OUebwhQtyWqOHTGG7sLWTwO+/oIagkngW8xL6xTYeU8bqRcvaTKBOpkzImSNA8DdfPcm4ib+bz6zb81NcXc9RG2wpx+eUCGCsTHkA9QE7J7UoySIH/P5guhqB2bt34+tRYit7gr1XMp6lPJfEKBzcUhSVa+/l56CI0H99f/vHZXxCfJhTYQS//YD+lV1kjT2ICptxr05O5iIPZADDui+2Q9PI9GHz+O5k1QK9sCNG8ftyZnBWilS1VQM8YY2EKGwxYq2pSLHAM3mGZopUZyFrwZHWrV8youFg/FGSYN9xU715h7UWvmiAAnRj6PmQyb1eZ65V+BCsXT4iCYIdapB5utgTVjzqQcuZZjwDS+lflOP7vZUwWaLmu9onkDUZaDf0SUWnvcSNlGRQ8JkYlh6hNdlXN0dQIGXx4NjWCtaXvTUrG1JcgkWeusY3bA037P/7SJnlv+AvswP5IaSsjn0ibYm8pataaLYnS1GQDxYcKVCDwh7HLWT+6PmnQyH6Xd5f8j+t9EfutsVEbpZdCw4kBMw4V9b77ExaV9ku5eWMR+VzmDr9YjPTzEYSpEv8Vnmex/Z83l7SgetIALSWRondKjcPubFrBoWqg9vjFiiKJ8srkohdcU0ZYSt2dLhFapCgoW0xgyha9Ilyr/ej/PlHz95CDFkXZl4N8I3ATey/5vW6pPILdGzX8PSvXOTNjVm+/PYrLVMKQI6X9Cm1DDC2aOyyw9iAxgaZ7r8zcggL+mK1IoMJstfEDoiubLeRLjxLTTrLaNXd1ce78EBR4kmVYuoCwKonfG19kqCAaX7NVMKpoXV/UJXAZylEK4uxc4APP3cYZagPYP0rfa+jiF4aam5N9I2PDb3CU/som0kktUOVqRIdS5IS1cR0hw/ZlbrCCelWBxIqhGbIQ2k9EnuacXVbh4PQf4XfKaMwxEs2uf10sQVj9n02YVHOKcS43JyEprbhbbW5qqHSVR/m8PwUdcFn4JeUMGM6KUXS/1pInn9Vrl5a+qXgcu6E69CdLJIp4XacuzdJzchGGczJRBlqeq03GU/jGn8rlxN1fCvXAKBurwFp/mxMExBoegWy0xYzgOVePWDuKJ0YnUYHXBiil0jIeYKvsRT4JgTMN2fGJZg6gNDXptvGBF0ZuhhV9+HNU289fX/acOpZJv408R33ZKDr+mNiPbFXFkxYPxsjTfTeXuGlNsHOovOc7t8VNV7cYhXryR61xz1VTfpYzLcDlAG4YgibPl+MnaCgZ0cereDEl5UxPEgyHh2Z78kdgoJmXrFvtpt077NprJMnbK9hxexoRue7qIYy7JaL+6zMrgcB72XGYbsCBSb06fi+m/pq25xHtZfdlOfGBRF0zLk4zxqGK3azxkdJ5hmLT2KrGY3Nf4vSQ8JWCDvLi+7jGHS1z+iJ0aEWL/toaYwP0tWTUxR5mv73sAz86vQQ6CtXfDedPgI3FFWNJ42b0l8B4a/ZiLwRCTElthtL3tk9veAylmo2rJo4tsQ0bLGqp81Qw9VAcnU+bshQT5qm66foylbAnaThgV7kRJdFl+Lc38oTD1lj93x7QcP5F3DkiyV3XuquSqfXvDiWRzLz3fZu+KVVuSvjvrBnvPw+OZOVaWyqG/H3OuJIF6C/8fziXeYWuzmr+HAA3FgBACVtoPBmlHGYlM0R60tQS4OSrvkgCP3P1bCVzWUPMeqGbffctFMrzJIz7Eu1GwMwTiXw6Vr7NFkqAs0WLcMsqy/W8+xCdSQ2wwvakLoIPiCXA5tWjM/kIrE9IMy8xDxqmUQcx0bbff43AkPrMgH0FjourYx1b4XhBsean3etLzP7/XaqnYEwEqRUi3wmhoFUoXYl3+WBXkDmYPSG7oJmWVjCWnGdn89fdxeAJWbPhbkw5ZX6j22rFmQdzfx9bVZRtWAnFMXoPzVV26mT6qW2OuyIzJFY+ikKrsVLD+yzUw3uDgiKTVf57PAGg/AaG2M+cBT0uA10Q8k7nYrP+VLIP2ZWYQuZ3fYOhULTi2xa+BLFvc3jVd5eMInZ2HO/yAjebW0uPOl3q+mu/vMkA8Qjks1tAJD2Bq2pgs70i8F1bfZvNjIP2xO6aM1XZz5VGr21xQIpp4b81nVtC+oP8NzFOm5UaUAapzVEs9IFI3laCkilzEoof4OKp9BI1e9d5Dh1kvw7IJtpb2w81J23Gpjg9kEK4s69m5q5HVqQ1v4vX99UA4ODYyRN69PDx2qsrEf7WAC7NMBDBsV4ZF8mbg1doX3YuOJR2R23jTa8eXai4EYa6ybyz1JzT/MCyP/OS3gbUAqLaicTlozQ/F75DrGLT30W+/sKe2GvIJPDsud7oaReegUfeiepY8/TvWkPU9zWlUMIaoVcylCxp+LMb7zELPu/DVxzrgf4mK1d+Ugltb7ctYwtcpx3iMJywNfZzt/eeCWxBzB4PT8ELk4bWLGeUxMxin+GktBYWbfcqL2DGbKy2cnk+v+L7IjZomJFiOVWLSe1sLSk9Gi+fAM2JYUY05GR+TDnakfy5GYkLgep1m0CBMg5PgVWOis4KhSZG/yeSAcVTRTYBQHKYH4L5/J/L0EdM0XfRI2RCzurtYeanQfCQb90zOMDs5sqfAkE2XjHygAywFY5gcYUbJ+d6LNtk/i63ydci+Q4q0wtHJ8rXVLgrXPqtOkWH6BfBTkWmVSS/Ht1dlaB6ytYvWVQGOcBFNyIbxQFqHmoFP9WKgqAtp0x6/OHpZW5I3Ext7O1yTkPLlP7HM6tTwsnbbKxmC/aoS4ynIpZquHSKqXEhK54pBbV3M0Bnelt83WV6HcloAkCAcGLBU/2uZcYG+mq6zc6/8UKKElyRLtPDKHjpU0IJ//4G9vJtFnA5qlQZB8ZKsbequQmaYyu1gBSSB/OTqXi+j+CBwJMoMk9iHFN5cJ4Awj6mxMkXlfWmpND9t36/08UXsa4uYCsBCY8asMK9uMsVsn7dAD9xpqub02vntVNl27dTf8PvBA5l0abjKVQurtmdKcJ5JlXotvIN9yIo8K7POd6y36+HgCFWCCN8mCRi1GLrl124lpDtxHVGTF1zA4S5nixnOM9DEcmE+K47oeqtkEcW5NR+p1aIUQlStvi8XHTE90TP2Jw/hjaJElqi3oA/vhwWJ1xr8hetynrV3a2FjORNkqPmw9e8U+ZMQtj6fYcJUDGFfNXQWRLBWbQcaoRdDueX5OHM4RqgUHu9+RflvIL04vIlY19WtWgh6kg5BWPbRyfBoP4MJ12D7MjvTZq/pKshn54zvCxNjbcLsdblpuI7MwyNJlNROgA0POk7eIqblVxP5f/RgNWDV85J4USPAyhb6bdscVgBF7KzWTZN46nNwg9CsBlSApt13l1SB0/Luq6LkNv0v5KOVJ6gY2Mg0Q9kf7jUyqJPuM5CUwSc5CnYxPpxGb7/xjF2LgfMShT/dC1VxZwqR6EMbGHsYaGy3bD5AbDtYccA9nV448VhubpB9ipK5UdfnsvDybnBYEQGh6QuGPDmNMyLOsgYO5UBk1un/kdaB27Mi+BsDWTArtvoQzrHT/3pWt89kRGSIAJtycygnYhBRXLp6hnYHlJPY46ilxZhMZwWjnmxsA6d4BB1CWGUtDlnfnmAOW9U2ODvQzYaWFduWANyspoktrVXchz4KER6VCG4R8Z78atikVmlYdYVqd/cpJM8a3VVBOKCE06S7/sRLmwCgAi++Ctr7CBei3kLdPLHfAtZsTFeOuKu2oJBG6vwM7xfcRGPTCbvbCbGkjzpU3DGBb32aXvXXdHTv3k4SqYdftA+cdkBbFCUJoAYlh6xzopfu0Zoe/2WMcA3paQXTimjJFpsiOTE0O48KNUD9xvtHDysMt4FWN3SjHITLqlsIb++5q1zw4VtuTQVrkbatbfq7OzyWWQK5+ikpja31++iFiqmyF0hP4Jy5w2bsbKgR+zDOUikw92OOPohvr6AfhMGZhCFvwWLPJAvZgVLVtX5DfW3pwNT8sE2sTrzXOE93QxaYe1kvQqcQfrOJoqeTV02QrvRAyhTVqnUSBhNVcmS5ROirsWLJbEsCJjSLDQNZH5oD0GhR3dtrbCU6x9UZoKmCvkpVIoxv1L/a+bjavQHRyiaEs0b6Bo7Z3tT7Jn9E+zPbiSJjT20U6TYEYA9CKCITy5wDd3XdAd206v4XLfcthVxe/DxA31wp6gQCvIR43iPRNanu/mDODloEN3id06PXVI0TeVO+L6Hg/zK0iIhIJRWHfyapBuU4kXssHjBG7+jEF1B8EA6OHfWHu0ft4f2wSf+8TNOgRVfIMIh6VefOk+CeT+0TYvUVDH0cYunvpmxeRA2OHGcn17/lSrML/M5SYgLm/hoy0zPIb/9uIRmMbn48WiYaMgNfzQf1uWBOSQlGfxIjIMWtqYb/lMvSgMHfX4Nz24CgkpvPMpaJ5ySLpgHxm4BBnA1olDj4bHOOtQP5imKb11r472xFjJH2KHTCamek96YgN8YP6OfawnBuA2M/uNkovQf677Av4WScheoGhOsJi+k3TGP1S183wn9NNw6wY+QoWFJaiaqkSCw8pUkiz/HX8w/Ge5MOOsBwYZ1MMJzGjNlGG3dwJVvQHOK9Ye9kzh9vWSZtTlp10yLnAaw0lEKC6xOPB3mcnWHZ8cDsclBDUkR1L+U2H+Mkwozzo+m9ZD6DrtswQ2m9lXazyN+UM7YV837rhMi/Mu/1XBQk4m/xlcFE31ZnrmnK1DBRnRmWuiBncxx4J6J/mV6lv89lhov1edPZ4dClOxMxLAKi9csCCBoSa+IVHN4ML9IbpwpqpGgxlKre9QZfi5x2ssiC61UqtheGz/wKVDOmmRKwSsfGsV/9sNYh2TsE2XRzR0yMRgRtUMmOnCE9B3U6jRZ+7qsQZNaLq+cbP4HBTezX/tdmuAeDrIiA+KDRsoKz3htY3szacjYNJu8h6lhffe7W/E6Zwit06IkAAARZBlEn2WpnZKgjw87ZrLY1dxMyfHdoTGX/kaJqE/t1/W3ZhW2Ei/C+mLD9u8Wr3f1rdEQjVrkDaqG5b31VAPQa62V/tSc4g7Vtwn40TYuzsQTo+Ad6hjoQ8UQQ5tnIv8nfCHQyfbOK7UIKOI2U/9sO0D71QjFjhshNsMN04eG2l8P67hRgr5ewQepTkVR45CFGXEhcko4ivHncvW/YJZwhDZOJcgSZcv6mRDIXiMRbZfadgnSg8C0Pexp4BiIrX+HHsBSv+OY8LYwZos26m6JsThILHCOPgMH6xD7T4FUzIYAZTjkY1/w0oSR4fTPF6HouoXVUTjmoJGeBdWEX9A0h5cYSDaBh5CATuO2B6LCwu5seNSvalROvK2PNAvkNbyFsdFHa9mHa7ALIoR/LvPrkAhFTY1F+xnbNFYG9oRYUjPgpAk+AvxAx9eO6z7XWl6Rf34A+JAOn93y1LlfuYxvtSuDn5r5yR1FLLTA+Bl8v8a9X/8AeEp+fYnTTdUP7akjsfIf/zfO8ynjaheonRt/SqGsiH576v/EZqP2g9DOfOu8V4tOULXRnCqUj4pywt2jWuy9VyTgVNy5aNWLOg07B+aejg5Yy4mCk3KwT9bjIIdJRMZ4hwc427OmhkpzDLTk5tDP+nXm1Uj/U6y+n9XGgwcvDWef4YWQucuOibbBUiMBRX1aqcx6+JsCT7tje/LVXTZjVqcI0sy99xZfOBOYhosLdleMGPCbvoQjmGX+mdZ348Fysq8N7zGBieH8o8/eb4OkeIumwXEONe+Ujh9SDkXe8eAKr4JzDaz89xEu/Puun3MGKVwm7CZQ5BpZQU5Ucp8LM2BQRl96OeQweNes3qdqGrazbUTQcyspkAje39wLJY+vvp5XnnsfdyMZXqaku2exA0C4pJIuTNjCi71E1zofx5zwajFFk9Ip+ijv/vQgC8C/dhEojeaG6S/l4vaWFTORUweQF8YOqR5rthMLVhMKAgqiz4dhIXEpIO1kn8FQEtatmtq1GdvGOaJ8Y7+ny19J07k0GMLFRZTwS6Aet40hzB2FyDRDr8q3NdsOhTTfP4lbv+vDGtK+DCaXyX6YCfHdhAvsw6u2JfN3K75yy3K1CjhZq3lV9cXwQcs2gOmfq6iEs2mrdRxF0jS0BUVw0oDiaYD+ejrSBFQwGrePw8DiAJPL/ApXxaXGPd7nrGSkhVYOYv+OThGl0Z0pZB897Rb40PpmLUwprKGSoBz8BexLRt4M2+i5R+EkFj/JerVVldsqlH2/HohIwpkwCNI4A2g49hyF0ysIUZO75UmvrPchPix+5fLzhI2cliS4nZYDd5bdRYZ5beOns5RfmxolDLE+jMaTqc6jnBy8ZnZAnQ8dvTw9lbh72njjX/kgLPvuE4aZpxffpDO/zabDHXYOReVK5gkkS4LdMGxeS1uwaP51MvnzJV2D9eyo6Ti3h2FKwCMbhzD+LlCPMhZ3swZldvKHN1RZXsqrH5Ad8NOlRJwShhcDUmCprf9O79gGFeyAbv3m5g0cW1J1J3E6qDpI5eZy6YPdpTcmGO1lK/1F6e7sbJL4Wy/WcjUy+Fvh4YiD8d87Cg5iOpQDiUB1kVi+hRgrh3l/NH0+jDaNDaTjpX6g2u5jMcAH2B48Imcjz2MHLu2/Xl2+WEU7J68y7kfjOyDywe5JfDn6Tp8kjGWH6CYhvaL6MRCkpWruu8N5JVl0lItbrnz3LqV7Szq7ywHqpvCOWsf32WtQ38G39ea/8NiQgcE4vwADZXRheueWeoeIPQrol5pDMx3gisYvWOTgrLNzAqYby0G1mkJ2ebUNHqfPkM9GLcAuHSNk3uN/mGMfA38va8wYZ4lQm4jTwbVH2ukYNAOjUM5sJmlAm1lhep01qkfNkFYWdg4GJERTnJUoU4O3vRQ+mpyCsf6SuNNrEWl5FNDof+DNPqjIvM7/8FzRjsXYoroq+iWhomxtRekNmwHMdz56f4whR3bk6F/n7x5OeNbckuIteGgZBE7TQrB62X+eRnTgzmMU/mRKVVpTn+PEQuM0nEUho5ffYErtkAF/sgCQ84AjIe8eBsW6e98AWPVdSPmCC94OFhwZ1A26mNBEd2Syb6vhCitqB8ahZHmPQ0GGJ8ElaE2uQX1qjBbd2Bzs6JmpgUQ2q27pyDftpsJ1Uf7MVvVdcBrgBjy6zFSWy2cDlq5O0ZqMVlltJsd+bvhCtEKVt0ZXchek4JrfTUb9eM3gqoL+ddWKEsT15KfkcF48SXhTkJiCxhY4KOVCCqn1QAdc2gl9SHaEZ73F0/qdTFTvHRsSQGF72NFy8U6c4ls1Cmq3/mYbUysUyekFbuUMKpAcu4Luq47gEbr1BbzmrmrAFQet0LgcxkvgEsnhNxZW2+G5UMrDiVYyLP9nsnSLYHxkUfJ10NrdWYXFaX2TfueQsuD1A2DjJzDk+3GvIMu4lno4TF2/YE6/sLW9eP5w9VfMV8/Qq6e40EvvH4DCJQfVjCp/Y0JRVe5uUnC6VS1T6F77BuLbJ9/BXyAPN7YoDbjN+/ODG0H3J833kyUVxu+RZV7uXED2kjI/WJ7EashLpkFc5tdo/C6tM2dX//5I88RD7sR9AZ+3hM051aYgm4caaZuUL/B/KzIFrX2ufM8Eu4iCI+QK1UBnxxqy/Nmogh+3QY1ZowwRrK6k8SaCeDMsK2Vh0k7pkSEjs3O/rV1rdL0B2aCgfooi45K+9wDVw5qReFphdKLWmnmW1daN7bIgj3bYP2q/TGT1RRzftVaMNEgblhh02LuoJSf0vxuafLjs/bNTxj3dI32CBzC/KCJSW7UWpwzVBgb28a8iLhJb5ZnKveh7rf2HgVc4JYQDvkBDY0txYBrcgbMxDQu37hY6ttigeIqrVFAGfWrAEYD9pSbS5R21Jf+TKIqrpO0G5HM9ZaSqhagLs7sLxpJSrNT86WAFSHBpwTHLKEOQ9xadzpQk7rgcK0xEsvxdT9T5b5r3NxGtLifabkvF4XJ6hX4zjP/0JluMa1CHn4BxIzRFaZkgGk0AqznAFpSXfCgHb+vLAXspVfTHBcA9o9pfRdpwJ46d0Rs50iVgO7KkOV8KvUcnZ3XNRuFYyydWilpVqOVKPpCyzcs1zX6NpkvVpU3E4eE/R3dOYMfDH6EEuk3/LY+h1dXvn0stS0ERndpgxh3A7AxutJRHcBNhJ8I8qGjTN69AHK51OQsqsjo8B7kduBVRU5fvGmnQKrxaZdf8xu6X5V4TYQTmVTLHRbZWh/wmMWvkKdJrz5bZvLUmb7ylLsXUNwbsXxuvfXeVXBHu2J3IgbR0XPI1Mb9teeBDKJM48G2vsLogbCnmng+9IatOfHY73WQ0OlsARKZCcS3fVNi980H2UXHYFPeJjX0IRD2VnR8QCdG8+pm+wsAB9JlgohwPZ7MESup8Amr9jO5UWhlPr+7d8rAO5jw994vS2hGyWwGHbE8O/0VavVmD4NDkSPEflswF1kYXZDzA3/CWbOS9od/vwKwXhv/gBX/vn7bpFoLWltb930h5a9AzmfvLARXpupBDPpBwxt2l+VpeR4H9iIN9qAfsrp7Ouddjd/AgW+GTchxX8/rWFgBF+nXhB5l9+huSgGr08T/QnYm+BwdgrVU0WY0dNn57ismz2OVifv7UuoxDPKK7dbGDo15ISm4WuMYVwme7FmjLPs09GnZDwPpsluczfvV3tBbWM700/pddKaEIU7Lo5Xtg9LeExNVO4w9DSJrdl/j7ATObIr8TZGf0TF62qKN2WvISPvaBNp53ZxN6Ac0qf/ZRzNpX6RvD8fV2e02zNEj3sc/jC5CLPdzOTMN+Xve/REh/kfg06MDs0Ji5Jb0BMTZQvGzAw7o891kYSK8FEBA1yazy9YqvWGvvZgILusiKPnuHaSCySsadGq4dB/BeLC3dxPXjAmrqQ9L8W187XI8GZaSTDJ+ICDlZSfncLCm8XZW3c+LVVirZM4upC+hruOziKyJqJqXQH22uS+bnqSn7CQNM3bQSkA5N/+0HT0sltA00U95bWcBMn1W/XNLNwuOSIMHMl4xOuuJ92xG1/NnqoLZSkXMhDjq6BBn2mpPmGOR9VcvjiPBYQ52FOjdLNzOWAeu08Z755fB5BfEDEuqhAz26rkVxQ5o8nY+00g2TBMxxDS5YmbNaEXqVt443Tioyf8/6LUl04Vcth2b27+TP7UlLCW219sh9pDddf0DHalHHMwCvtWsL3AYYuAH0FHDhNLUvU0CaG7I39Lkv7mzm1eqD15kdaYkNRgBJUExeFZNt4wrqo3CGpiTfl6gfeGsgbIvKKXURQsJs8LRc2CwE73Nfg2TMIJzNNqor//a8ONrdWaAMbhdzCKumGBqSQ23qpiisfwY3XeBEy8195G8zRookpyW3auvTeJHEpp36hAPH0yXVYuFckVcQeHoRQO8sedGXOSBZ1AkmTMAK7raAzWYQs/T2SiKrimfLvJTzImE4mtFTNAjbgkrlTwfemfddfwNNpvWyBFGqaddHKD8UjbuItFai52mxzeQDUVC32hpFCmeHQIv7+Q83N4satWiDF/QPKzoRWt3KWR+ZzJ0NJrdmQASsg6foBLVzQYfT4wtJdGw0o9n4hy3vpnrq4+GqBnlUjViLlXclOpHtRMnBEcbKVDNtCNwel15Ox9A3QqHDQkZLvGaHTusN3mmnoQzruCTsPsFvAXsw8GVHizDc4qjnlkqr8VnTIrAohwUVo0+i+LwxfSSlzdfKHYpaJzfFeeyinI9IK3iYE1IKE3WiTp4OVYlt3ScFKH+4FZs1prcbQXWSIyqBwCMU9uF0R1w56kYm4KUaf9wXX/Hdim6aAyxo3RzD+YiFRqcTol8QYZVL2ikBGdQZ9AUNOdNbtwJgy1FA2eYrPNtuzGRfaZ4NKmdthtbEEQZaGWhrG88NSbJhgh83kc55LA80ydtLZQfMNhwcRX/WGjQO0iwk10A/jmZ45PxwzfabIoJE2mqGJcGR/euQkDjUgOAn/yPfNTQyz5aM2O56YzBeRTYwQDWJQj983G0V811T582YNCwg0if/DQwua4CVBiZFEE2yUZ2/Qjbhln6NxKTY29cCRnZ12HN3nH7sQuGrNmkktTOqH5xn4iLZayY9MjL69nBpkNn2iHGtsaFguU40+h5QA8KTrXqCQ7Aam2s2Gl8v5AhJz4VQuKZEmImd5/4F7HIZd3eQEF+MPrcJreopNfh8SbqRI3WkqJbIdD2DRUe2KGjoaKA2LbGhEhyv3du3kl6h+H7Cp6ZdvXbuPYDRD9seTxoFTYd4PKlnuq6eQ+NqoWuBjf0OiDTMyIeNnRJSgnr2Fpjpit/On4ZF2oB+2ojIjThOLYvM0l50UORSaRSdiVLZVstgPfm9vMEoUMHcPnDrWMthaOlB36qYj/XMgJFEU6GJHz3SIIzgmooCjrVwMlc/pbNgGT6TtTp5+0/dMowUl5pzHc+GGepQ6tKmA1MPZ2rrz9u8jaVhqI1k2fzRMJM5WBYmtehvhjSTyud+lU45lWpc/trJLIb3WDB7x/Hnwx5wiTAW9xwTuxiuXBGotiyBlB26apxlu5t+DYx2/z8Y3CtatSDNzgzBrG29p6EnX4EAABi/naj4LfWp1vTf1irS9AM4C3tqwE1QkC3d74oG2W7dx1+RjBTFDs13yt7x4wG6RRWfll4ryf0/3Jfzpxo+6x8f9GCI9F1syQI1/6Zjk3vUGSEeKIcydEqW+wf4pYZOgcdv+YC3PXqydMp4OAsh/80OUfJIj/TBmUYAK5MSaZMBadf/tiCOtmyzkkDaGu0bgbZFO9jHgZXzl8cEV+hfBf2kpuMIfHk/Js1QsucPSZvXMT9GHHB0nk8ZFPZ0ueiP3pNKpA/oe93SVYtGsn34tr0w8NKxz3uSvpb8fFUsx+kckf+yue8aaLruI2hj/O6vDvd83hIj7ATPAY0ChuH0YY7yKYWkMw3U7+RcCLLGiMRhXPlX0WS9fRprBDJRYGoNAmVpOOSFuDmXoqS+pbwQNIHTyg4dQRPFonDMAsA5+L5ikDMRZDDSW552brgev2feqOoi5z+cqsYakt3fT7oml432vYppmHi+H0RXeI5nbHxi77UXht/moBaYJcrZNWsRewDyaNkU8poP+8PUvam6wUIDi3+W83o64yJol7JuJk5bEfw2Lh7RvvjED/OT0CHizX+TRbapA61+Bgt3mVkVLAAmtGw+rnotoRWYWOayxm2fmffkfu1bcoQ3l69K8J+Ngh4aNlu47TXmaXDalSLiNR5Y0bj1wwaVSDnRfC55p+MVVsYaodj6vTPi2ZQqb/P+q5ayeiO9r76RoCENZQ+usvG0pKBeQYumHJJ1t9kVQdjCMWTuxvnDgkw22vE4fHTWhNsATdEFDV//DhjvvEgUIOEarYpR/vAaURz4SGJlbzSWf93XyZiZSi8tK7lMYps/CrN5gCMVu96ZteEwX+lUq2r6Ja9QiKpcT6gpWtApR2dfYNVO6762Ut5NMIlfV6QWgqB83alFmpVtJN/Pg2f7047PXJ+ay0O0XyEqY+0n+t+5sdMNp6ihHf8Jw3v25DvsKfUX2L7bEb2VGkDN6iRWUV7DzuC+fIkt+WgATYxhniGR07Ir/+8jKZLQD1UFppeJdaISzymPfQ1P9nzkpYEWedLl0ZU88M+1AJI4aVRI/RqTvqaO0kguAruxGib6pUs4HxE+fo6J8onSMRUWTDR3RMC5uJzBQLWcei2m893Sk0++LP7CFfsqEjHrusu71j1vlnaMQdAOpz/D3rKWIWo3kmJ/RSU7h7UGxSlDaPY7p5gFDvxt7HuyssjrzE1fHO7Sy70fbNk32GIGFCgF3lSnadQ9wAWHp1vCsqjlgKE1mCg3KMPCYh9YettTELohhT1Q4voY5VMzpUoicLu1ZBXXdKLYX1ILercuQiVsm2u/5O4ZLpdwbBg7QmN2+Ubqqy42wsA+n+hGKBFYO9XwgagPW1pBdnECxPAFANdSuFToGEXKWODVWuE4VSp6uLhijR0rHVF6moEg6iFpue46+5/rvjq2xQUm6EyxXuljwzVd3YnKO8duTYf1MB3jJV+CPFNvcW+xMY2Y/rfr4V4eeoJX8SXqr/cG53Gqw41qTG98YGZ5ZiOQRLrEE3zaOOlrE2sivLJPFqykb6gZKqSz1GJJxqOPIb5h5HrQj8+uKYVslqrzD0vIHK4oCUNSRYejLp6OxdexFJQdl4g0lDnmTktPXdQO6yCNaa0Zhmo7q/hoTDX6/rdNoVckAnTpm69D2T07+EUFHM9D4kaCp2vTcSih1v5mye8DPZ7oo6ONWH9/t+1b6qiJS8MCRcuaGI5p2xPWDVuDwBJH4Os1CYiYqW7voJ0j/6X5A0tauwhuwxumL55kRiAfrkBwGmMEpzO+3bs+/gPBTHpc8gmA9qjjoxYKzseLGnCgMKE+mt8xw4Iooo8g5YxueBMYJjTEKGJREk+TrLTOuDLtLWxtXhhPJ7F1WSuRfDvAHCmFPfkzIvReTPUxbyX8Tk/ex7zHl9TWv89tmVR6Td8yZKgS5h/Fh19pVXwXHMAKk74WTjR6CXrhU8vgk0OjUhJZyNZsjrm0eBdnmsXuW8UcehsXX3ZxjWPogYTGAdt71J6cE7Llh/DtIZlYqOiKCaRntL9hEEQcFVcYqn0ExgFhvuSvM33vNwt/D26pq1uZVBTMNv/36MGcuTwzPNc5gWcbja7/R/pIpTmAUM4bvJgSTo38ooaf1hdeabrQbvw6HykVklFSiIyCsFE0Yvv0qVHKI41yLCDu8u5y8eLNEft5ItYhWi1BppdimeEiT0TT4JjWVYuimIRR+/shzo8s1p9oOcAxlZ+vvfCYoZ+xJ8V0jNrzr9sixdhr1ZJTfr11LZ7NzssbBtgWRfyf87K8VGsXIkz/+woMKiWH4Kd3tSHPTXIe4EMuAO2Vp0aDJZLNR2+axqBJ6AeS5bV8vyZDKKg20yDh/673TXfvVoPEnCUenQ41+IHZIUb5K48rSD/JPvAMfBdWmFjDfx/19UXIxFJdBxYXELRSN9VvA4u2TftXl6Wz5TsgAAAAAAAAAAG+PoAABQPxAAAAC+wnGRkJCQkJCQkJCQkJCQkJCQkJCQkJCQkJCQkJCQkJCQkDdwAAAAAAAAAAAA",books:"data:image/webp;base64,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",ai:"data:image/webp;base64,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"};
(function(){
  'use strict';
  const ASSETS=window.__SHEEP_ASSETS__;
  const AI_KEY_STORAGE_KEY='sheep_wb_ai_key';
  const legacy={
    bindPage:bindPage,renderPage:renderPage,go:go,vDaily:vDaily,vTodo:vTodo,vWeekly:vWeekly,
    vTips:vTips,vBooks:vBooks,vNews:vNews,openModal:openModal,closeModal:closeModal
  };
  let lastFocus=null;
  let reminderTimer=null;
  let aiBusy=false;

  function clone(value){return JSON.parse(JSON.stringify(value));}
  function getAiKey(){try{return localStorage.getItem(AI_KEY_STORAGE_KEY)||'';}catch(e){return '';}}
  function setAiKey(value){try{if(value)localStorage.setItem(AI_KEY_STORAGE_KEY,value);else localStorage.removeItem(AI_KEY_STORAGE_KEY);}catch(e){toast('无法保存 API Key，请检查浏览器本地存储','error');}}
  function stripSecrets(value){
    if(!value||typeof value!=='object')return value;
    if(Array.isArray(value))return value.map(stripSecrets);
    const out={};
    Object.keys(value).forEach(function(key){
      if(key==='aiKey'||key==='Authorization')return;
      out[key]=stripSecrets(value[key]);
    });
    return out;
  }
  function sanitizeCurrent(){
    DB=stripSecrets(DB);
    DB.settings=Object.assign({},DEFAULT_DATA.settings,DB.settings||{});
    delete DB.settings.aiKey;
    DB.settings.aiKeyConfigured=!!getAiKey();
    return DB;
  }
  function hydrate(data){
    DB=Object.assign(clone(DEFAULT_DATA),stripSecrets(data||{}));
    DB.settings=Object.assign({},DEFAULT_DATA.settings,DB.settings||{});
    delete DB.settings.aiKey;
    DB.settings.aiKeyConfigured=!!getAiKey();
    ['dailyPlans','weeklySummaries','aiTips','books','readingNotes','quotes','newsItems','aiReads','backups'].forEach(function(key){if(!Array.isArray(DB[key]))DB[key]=[];});
    DB.dailyPlans.forEach(normalizeTask);
    return DB;
  }
  function migrateLegacySecret(){
    const old=DB&&DB.settings&&DB.settings.aiKey;
    if(old&&!getAiKey())setAiKey(old);
    sanitizeCurrent();
  }

  toast=function(message,type){
    const el=document.createElement('div');
    el.className='toast';el.setAttribute('role','status');el.setAttribute('aria-live',type==='error'?'assertive':'polite');
    el.style.background=type==='error'?'rgba(194,79,98,.96)':type==='success'?'rgba(68,151,105,.96)':'rgba(80,116,210,.96)';
    el.textContent=message;document.body.appendChild(el);
    setTimeout(function(){el.style.transition='opacity .2s,transform .2s';el.style.opacity='0';el.style.transform='translateY(-6px)';setTimeout(function(){el.remove();},220);},3000);
  };
  saveData=function(){
    setSaveTag('ing');
    try{
      sanitizeCurrent();
      DB.settings.lastSavedAt=nowISO();
      localStorage.setItem(STORAGE_KEY,JSON.stringify(stripSecrets(DB)));
      setSaveTag('ok');
    }catch(e){console.error(e);setSaveTag('err');toast('保存失败：浏览器存储空间可能不足','error');}
  };
  saveSoon=function(){setSaveTag('ing');clearTimeout(saveTimer);saveTimer=setTimeout(saveData,300);};
  makeBackup=function(reason){
    try{
      const snap={id:uid('backup'),createdAt:nowISO(),reason:reason||'手动备份',version:DB.version,
        counts:{dailyPlans:DB.dailyPlans.length,weeklySummaries:DB.weeklySummaries.length,aiTips:DB.aiTips.length,books:DB.books.length,readingNotes:DB.readingNotes.length,quotes:DB.quotes.length,newsItems:DB.newsItems.length},
        data:stripSecrets(Object.assign({},DB,{backups:[]}))};
      DB.backups.unshift(snap);
      const normal=DB.backups.filter(function(b){return !b.important;});
      while(normal.length>MAX_BACKUPS){const old=normal.pop();DB.backups=DB.backups.filter(function(b){return b.id!==old.id;});}
      saveData();return snap;
    }catch(e){console.error(e);toast('备份失败','error');return null;}
  };
  exportAll=function(){
    saveData();
    const d=new Date();
    const name='小羊咩咩工作台备份_'+d.getFullYear()+'-'+String(d.getMonth()+1).padStart(2,'0')+'-'+String(d.getDate()).padStart(2,'0')+'_'+String(d.getHours()).padStart(2,'0')+String(d.getMinutes()).padStart(2,'0')+String(d.getSeconds()).padStart(2,'0')+'.json';
    downloadJSON({app:'小羊咩咩个人工作台',version:DB.version,exportedAt:nowISO(),data:stripSecrets(DB)},name);
    toast('已导出不含 API Key 的 JSON 备份','success');
  };
  normalizeTask=function(task){
    if(!task||typeof task!=='object')return;
    if(typeof task.title!=='string'||!task.title)task.title='未命名任务';
    if(typeof task.desc!=='string')task.desc='';
    if(['high','mid','low'].indexOf(task.priority)===-1)task.priority='mid';
    if(typeof task.category!=='string'||!task.category)task.category='工作';
    ['date','startTime','endTime','remind','lastReminderKey'].forEach(function(key){if(typeof task[key]!=='string')task[key]='';});
    task.done=!!task.done;
    if(!task.createdAt)task.createdAt=nowISO();
    if(!task.updatedAt)task.updatedAt=task.createdAt;
  };
  migrateLegacySecret();
  DB.dailyPlans.forEach(normalizeTask);
  saveData();

  const style=document.createElement('style');
  style.textContent=`
    :root{--font:system-ui,-apple-system,BlinkMacSystemFont,"PingFang SC","Microsoft YaHei","Noto Sans SC",sans-serif;--text2:#66738c;}
    body{font-size:14px;padding-bottom:max(84px,env(safe-area-inset-bottom));}
    .top{min-height:78px;padding:15px 22px}.greet{font-size:1.25rem;letter-spacing:0}.greet-sub{font-size:.82rem}.p-title{letter-spacing:0}.p-sub,.stat-l,.stat-t,.f-label,.tag,.empty-d{color:var(--text2)}
    .brand-img{padding:0;object-fit:cover;border:0;box-shadow:none;background:transparent}.side-foot{padding:13px 12px;margin-top:14px;text-align:left;cursor:pointer}.side-foot:hover{background:rgba(255,255,255,.8)}.side-progress-title{font-size:.82rem;font-weight:700;color:var(--text)}.side-progress-meta{font-size:.75rem;color:var(--text2);margin:.32rem 0 .45rem}.side-progress-detail{display:flex;justify-content:space-between;gap:6px;font-size:.72rem;color:var(--text2);margin-top:.45rem}.side-progress-link{color:var(--blue);font-weight:700;margin-top:.58rem;font-size:.78rem}
    .daily-overview{display:flex;align-items:center;gap:16px;justify-content:space-between;flex-wrap:wrap}.daily-rate{display:flex;align-items:center;gap:10px;flex:1;min-width:220px}.daily-rate strong{color:var(--blue);font-size:1rem}.daily-counts{display:flex;gap:12px;flex-wrap:wrap;font-size:.8rem;color:var(--text2)}.daily-counts b{color:var(--text)}.weekly-stats{grid-template-columns:repeat(4,minmax(0,1fr))!important}
    .task{transition:background .2s,opacity .2s,transform .2s}.task-enter{animation:taskIn .2s ease-out}.task-removing{opacity:0;transform:translateX(10px)}@keyframes taskIn{from{opacity:0;transform:translateY(6px)}to{opacity:1;transform:none}}.chk{appearance:none;border:0;padding:0}.chk:focus-visible,.icon-btn:focus-visible,.nav-item:focus-visible{outline:3px solid rgba(91,132,232,.35);outline-offset:2px}.t-acts{opacity:1}.task .chk{width:20px;height:20px}.task .chk svg{pointer-events:none}
    .robot-shell{border:0;padding:0;background:transparent}.robot-shell:hover{transform:none!important}.robot-shell .robot-inner{display:block;width:100%;height:100%;transition:transform .2s}.robot-shell:hover .robot-inner{transform:scale(1.08)}.robot-shell img{width:100%;height:100%;object-fit:cover;border-radius:16px}.robot-shell{animation:float 3.5s ease-in-out infinite}.ai-fullscreen[aria-hidden="true"]{display:none}.msg{animation:msgIn .2s ease-out}@keyframes msgIn{from{opacity:0;transform:translateY(5px)}to{opacity:1;transform:none}}
    .reminder-note{font-size:.76rem;color:var(--text2);line-height:1.55;margin-top:.55rem}.settings-key-state{font-size:.75rem;color:var(--text2)}
    @media (min-width:700px) and (max-width:1199px){.weekly-stats{grid-template-columns:repeat(2,minmax(0,1fr))!important}}
    @media (max-width:699px){.weekly-stats{grid-template-columns:1fr!important}.top{min-height:72px;padding:12px 14px}.greet-sub,.top-r .pill:nth-child(2),.save-tag{display:none}.greet{font-size:1rem}.top-r{gap:.35rem}.daily-overview{align-items:stretch}.daily-rate{min-width:100%;flex-wrap:wrap}.date-bar{gap:.35rem}.date-cur{font-size:.92rem}.daily-counts{width:100%}.daily-grid{grid-template-columns:1fr}.task-list{max-height:none}.f-2{grid-template-columns:1fr}.m-foot{flex-wrap:wrap}.m-foot .btn{flex:1;min-width:110px}.robot{bottom:max(16px,env(safe-area-inset-bottom));right:14px}.sidebar.open~.robot{visibility:hidden}.af-foot{padding-bottom:max(14px,env(safe-area-inset-bottom))}}
  `;
  document.head.appendChild(style);

  function setImage(selector,src,alt){document.querySelectorAll(selector).forEach(function(img){img.src=src;if(alt!==undefined)img.alt=alt;});}
  function iconForPage(){return page==='daily'||page==='todo'?ASSETS.checklist:page==='news'?ASSETS.news:page==='books'?ASSETS.books:ASSETS.ai;}
  function applyIllustrations(){
    setImage('.brand-img',ASSETS.avatar,'小羊咩咩头像');
    setImage('#robot img',ASSETS.avatar,'打开小羊咩咩助手');
    setImage('.ai-ava img',ASSETS.avatar,'小羊咩咩助手');
    document.querySelectorAll('.empty-icon').forEach(function(img){img.src=iconForPage();img.alt='';});
  }
  function updateSidebarProgress(){
    const target=document.querySelector('.side-foot');if(!target)return;
    const list=todayTasks(),done=doneCount(list),left=list.length-done,overdue=DB.dailyPlans.filter(function(t){return !t.done&&t.date&&t.date<todayStr();}).length;
    target.innerHTML='<div class="side-progress-title">今日进度</div><div class="side-progress-meta">已完成 '+done+' / '+list.length+' 项</div><div class="prog"><div class="prog-f" style="width:'+(list.length?Math.round(done/list.length*100):0)+'%"></div></div><div class="side-progress-detail"><span>剩余 '+left+' 项</span><span'+(overdue?' style="color:#d96b87"':'')+'>逾期 '+overdue+' 项</span></div><div class="side-progress-link">查看今日计划</div>';
    target.onclick=function(){selDate=todayStr();go('daily');};
  }
  function convertNav(){
    document.querySelectorAll('a.nav-item').forEach(function(link){
      const button=document.createElement('button');button.type='button';button.className=link.className;button.dataset.page=link.dataset.page;button.innerHTML=link.innerHTML;link.replaceWith(button);
    });
    document.querySelectorAll('.nav-item').forEach(function(item){item.onclick=function(){go(item.dataset.page);};});
  }
  function updateNav(){document.querySelectorAll('.nav-item').forEach(function(item){const active=item.dataset.page===page;item.classList.toggle('active',active);if(active)item.setAttribute('aria-current','page');else item.removeAttribute('aria-current');});}

  taskRowHTML=function(task,opts){
    opts=opts||{};const pMap={high:'高',mid:'中',low:'低'};
    return '<div class="task '+(task.done?'done':'')+'" data-id="'+task.id+'"><button type="button" class="chk" data-act="toggle" role="checkbox" aria-checked="'+(task.done?'true':'false')+'" aria-label="'+(task.done?'标记未完成：':'标记完成：')+esc(task.title)+'"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="3" stroke-linecap="round" stroke-linejoin="round"><polyline points="20 6 9 17 4 12"/></svg></button><div class="t-body"><div class="t-title">'+esc(task.title)+'</div>'+(task.desc?'<div class="t-desc">'+esc(task.desc)+'</div>':'')+'<div class="t-meta"><span class="tag tag-'+(task.priority==='high'?'hi':task.priority==='mid'?'mi':'lo')+'">'+pMap[task.priority]+'优先级</span><span class="tag tag-cat">'+esc(task.category)+'</span>'+(opts.showDate?'<span class="tag '+(opts.overdue?'tag-hi':'tag-time')+'">'+fmtDateShort(task.date)+'</span>':'')+(task.startTime?'<span class="tag tag-time">'+esc(task.startTime)+(task.endTime?' - '+esc(task.endTime):'')+'</span>':'')+(task.remind?'<span class="tag tag-time">提醒 '+esc(task.remind)+'</span>':'')+'</div></div><div class="t-acts"><button type="button" class="icon-btn" data-act="menu" title="更多操作" aria-label="更多操作：'+esc(task.title)+'"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><circle cx="5" cy="12" r="1.7" fill="currentColor" stroke="none"/><circle cx="12" cy="12" r="1.7" fill="currentColor" stroke="none"/><circle cx="19" cy="12" r="1.7" fill="currentColor" stroke="none"/></svg></button></div></div>';
  };
  vDaily=function(){
    const list=selTasks(),done=doneCount(list),total=list.length,rate=total?Math.round(done/total*100):0;
    const order={high:0,mid:1,low:2};const sorted=list.slice().sort(function(a,b){return order[a.priority]-order[b.priority]||String(a.startTime||'99').localeCompare(String(b.startTime||'99'));});
    const timed=list.filter(function(t){return t.startTime;}).sort(function(a,b){return a.startTime.localeCompare(b.startTime);});
    const rv=DB.weeklySummaries.find(function(s){return s.type==='dailyReview'&&s.date===selDate;})||{};const has=rv.how||rv.result||rv.tomorrow;const tag=dateTag(selDate);
    return '<div class="page"><div class="p-title">每日计划</div><div class="p-sub">按日期安排任务，时间轴只显示已设置开始时间的项目</div><section class="glass glass-2" style="padding:14px 16px;margin-bottom:16px"><div class="daily-overview"><div class="date-bar"><button class="date-nav" id="dPrev" title="上一天" aria-label="上一天">‹</button><div class="date-cur">'+fmtDateCN(selDate)+'</div><button class="date-nav" id="dNext" title="下一天" aria-label="下一天">›</button><button class="btn btn-s btn-sm" id="dToday">今天</button><input type="date" class="f-input date-pick" id="dPick" value="'+selDate+'" title="选择日期" aria-label="选择日期"><span class="tag tag-cat">'+tag+'</span></div><div class="daily-rate"><canvas id="ring" width="76" height="76" aria-label="'+tag+'完成率 '+rate+'%"></canvas><div style="flex:1"><div style="display:flex;justify-content:space-between;font-size:.86rem;color:var(--text2);font-weight:600"><span>'+tag+'完成率</span><strong id="dailyRate">'+rate+'%</strong></div><div class="prog" style="margin-top:.42rem"><div id="dailyProgress" class="prog-f" style="width:'+rate+'%"></div></div></div></div><div class="daily-counts"><span>完成 <b id="dailyDone">'+done+'</b></span><span>剩余 <b id="dailyRemain">'+(total-done)+'</b></span><span>共 <b id="dailyTotal">'+total+'</b></span></div></div></section><div class="daily-grid" style="margin-bottom:18px"><section class="glass glass-1" style="padding:18px 20px"><div class="sec-t">'+tag+'待办清单 <span class="sub" id="dailyListCount">'+total+' 项</span></div><div id="taskList" class="task-list">'+(sorted.length?sorted.map(function(t){return taskRowHTML(t);}).join(''):'<div class="empty"><img class="empty-icon" src="'+ASSETS.checklist+'" alt=""><div class="empty-t">这一天还没有任务</div><div class="empty-d">从下方添加第一件待办，或者设置日期和提醒。</div></div>')+'</div><div style="display:flex;gap:.5rem;margin-top:.7rem"><input class="f-input" id="quickTask" placeholder="快速添加'+tag+'的待办"><button class="btn btn-p" id="quickAdd" title="快速添加" aria-label="快速添加">添加</button><button class="btn btn-s" id="fullAdd">详细添加</button></div></section><aside class="glass glass-2" style="padding:18px 20px"><div class="sec-t">'+tag+'时间安排</div>'+(timed.length?'<div class="tl">'+timed.map(function(t){return '<div class="tl-item"><div class="tl-time">'+esc(t.startTime)+'</div><div class="tl-dot"></div><div class="tl-body">'+esc(t.title)+(t.endTime?' <span style="color:var(--text3);font-size:.74rem">至 '+esc(t.endTime)+'</span>':'')+'</div></div>';}).join('')+'</div>':'<div class="empty" style="padding:1.4rem"><div class="empty-d">为任务设置开始时间后，会显示在这里。</div></div>')+'</aside></div><section class="glass glass-2" style="padding:16px 20px"><button class="rv-head" id="rvHead" aria-expanded="false"><span class="sec-t" style="margin:0">'+tag+'小结 <span class="sub">'+(has?'已填写，点击查看':'点击展开，花两分钟复盘')+'</span></span><span aria-hidden="true">⌄</span></button><div id="rvBody" class="hidden" style="margin-top:1rem"><div class="f-row"><label class="f-label">这一天完成得怎么样？</label><textarea class="f-ta" id="rv1">'+esc(rv.how||'')+'</textarea></div><div class="f-row"><label class="f-label">这一天最重要的成果是什么？</label><textarea class="f-ta" id="rv2">'+esc(rv.result||'')+'</textarea></div><div class="f-row"><label class="f-label">有什么事情需要继续处理？</label><textarea class="f-ta" id="rv3">'+esc(rv.tomorrow||'')+'</textarea></div><button class="btn btn-p" id="rvSave">保存小结</button></div></section></div>';
  };
  vTodo=function(){return legacy.vTodo();};
  vWeekly=function(){return legacy.vWeekly().replace('class="stats" style="grid-template-columns:repeat(4,1fr)"','class="stats weekly-stats"');};
  vTips=function(){return legacy.vTips();};vBooks=function(){return legacy.vBooks();};vNews=function(){return legacy.vNews();};

  function taskVisibleInTodo(task){
    const g=todoGroups();let list=(g[todoFilter]||g.all).slice();
    if(todoQ)list=list.filter(function(t){return (t.title+t.desc).toLowerCase().includes(todoQ);});
    if(todoPri!=='all')list=list.filter(function(t){return t.priority===todoPri;});
    if(todoCat!=='all')list=list.filter(function(t){return t.category===todoCat;});
    return list.some(function(t){return t.id===task.id;});
  }
  function updateDailyMetrics(){
    const list=selTasks(),done=doneCount(list),rate=list.length?Math.round(done/list.length*100):0;
    const set=function(id,text){const el=$(id);if(el)el.textContent=text;};
    set('#dailyRate',rate+'%');set('#dailyDone',done);set('#dailyRemain',list.length-done);set('#dailyTotal',list.length);set('#dailyListCount',list.length+' 项');
    const progress=$('#dailyProgress');if(progress)progress.style.width=rate+'%';drawRing();updateSidebarProgress();
  }
  function patchTask(task){
    const row=document.querySelector('.task[data-id="'+CSS.escape(task.id)+'"]');
    if(!row){renderPage();return;}
    if(page==='todo'&&!taskVisibleInTodo(task)){renderPage();return;}
    const opts=page==='todo'?{showDate:true,overdue:!!(task.date&&task.date<todayStr()&&!task.done)}:{};
    const wrap=document.createElement('div');wrap.innerHTML=taskRowHTML(task,opts);const next=wrap.firstElementChild;next.classList.add('task-enter');row.replaceWith(next);
    if(page==='daily')updateDailyMetrics();else updateSidebarProgress();
  }
  function toggleTask(task){task.done=!task.done;touch(task);saveSoon();checkReminders();patchTask(task);}
  function installTaskHandler(list){
    if(!list||list.dataset.enhanced)return;list.dataset.enhanced='true';
    list.onclick=function(e){
      const action=e.target.closest('[data-act]');if(!action)return;
      const row=action.closest('.task');if(!row)return;
      const task=DB.dailyPlans.find(function(t){return t.id===row.dataset.id;});if(!task)return;
      if(action.dataset.act==='toggle'){e.preventDefault();toggleTask(task);}
      else if(action.dataset.act==='menu')openMenu(todoMenu(task),action);
    };
  }
  bindPage=function(){
    legacy.bindPage();
    if(page==='daily'){
      installTaskHandler($('#taskList'));
      $('#quickAdd').onclick=function(){const input=$('#quickTask'),value=input.value.trim();if(!value)return;DB.dailyPlans.push({id:uid('task'),title:value,desc:'',priority:'mid',category:'工作',date:selDate,startTime:'',endTime:'',remind:'',lastReminderKey:'',done:false,createdAt:nowISO(),updatedAt:nowISO()});saveData();renderPage();toast('已添加','success');};
      $('#quickTask').onkeydown=function(e){if(e.key==='Enter')$('#quickAdd').click();};
      $('#fullAdd').onclick=function(){openTaskModal(null,selDate);};
      $('#dPrev').onclick=function(){selDate=addDays(selDate,-1);renderPage();};$('#dNext').onclick=function(){selDate=addDays(selDate,1);renderPage();};$('#dToday').onclick=function(){selDate=todayStr();renderPage();};$('#dPick').onchange=function(e){if(e.target.value){selDate=e.target.value;renderPage();}};
      $('#rvHead').onclick=function(){const body=$('#rvBody'),expanded=!body.classList.contains('hidden');body.classList.toggle('hidden',expanded);$('#rvHead').setAttribute('aria-expanded',String(!expanded));};
    }
    if(page==='todo')installTaskHandler($('#todoList'));
    applyIllustrations();updateSidebarProgress();updateNav();
  };
  renderPage=function(){legacy.renderPage();applyIllustrations();updateSidebarProgress();updateNav();};
  go=function(next){legacy.go(next);updateNav();updateSidebarProgress();};

  const legacyOpenTaskModal=openTaskModal;
  openTaskModal=function(id,presetDate){
    legacyOpenTaskModal(id,presetDate);
    const original=$('#mOk').onclick;
    $('#mOk').onclick=function(){
      const task=id?DB.dailyPlans.find(function(t){return t.id===id;}):null;const before=task?task.remind:'';
      original();
      if(task&&before!==task.remind){task.lastReminderKey='';saveSoon();}
    };
  };

  function reminderDue(task){
    return !task.done&&task.date===todayStr()&&/^\d{2}:\d{2}$/.test(task.remind)&&task.remind<=new Date().toTimeString().slice(0,5);
  }
  function checkReminders(){
    const day=todayStr();let changed=false;
    DB.dailyPlans.forEach(function(task){
      if(!reminderDue(task))return;
      const key=day+' '+task.remind;if(task.lastReminderKey===key)return;
      task.lastReminderKey=key;changed=true;toast('提醒：'+task.title,'success');
      if('Notification'in window&&Notification.permission==='granted'){try{new Notification('小羊咩咩工作台',{body:task.title+' · '+task.remind});}catch(e){}}
    });
    if(changed)saveSoon();
  }
  function setupReminders(){
    clearInterval(reminderTimer);checkReminders();reminderTimer=setInterval(checkReminders,60000);
    document.addEventListener('visibilitychange',function(){if(!document.hidden)checkReminders();});
  }

  function contextForPage(){
    const compact=function(tasks){return tasks.slice(0,12).map(function(t){return {title:t.title.slice(0,80),done:!!t.done,priority:t.priority,date:t.date,time:t.startTime,desc:t.desc.slice(0,120)};});};
    if(page==='daily'){const tasks=selTasks();return {page:'每日计划',selectedDate:selDate,completed:doneCount(tasks),total:tasks.length,tasks:compact(tasks)};}
    if(page==='todo'){const tasks=DB.dailyPlans.filter(taskVisibleInTodo);return {page:'待办事项',filter:todoFilter,query:todoQ,completed:doneCount(tasks),tasks:compact(tasks)};}
    if(page==='weekly'){const tasks=weekTasks();const review=DB.weeklySummaries.find(function(s){return s.type==='weekReview'&&s.weekStart===weekKey();})||{};return {page:'本周总结',total:tasks.length,completed:doneCount(tasks),unfinished:tasks.filter(function(t){return !t.done;}).length,review:{a1:review.a1||'',a2:review.a2||'',b1:review.b1||'',b2:review.b2||''}};}
    if(page==='tips')return {page:'AI 技巧库',filter:tipCat,items:DB.aiTips.filter(function(t){return !tipQ||(t.title+t.desc+t.prompt).toLowerCase().includes(tipQ);}).slice(0,12).map(function(t){return {title:t.title,category:t.category,desc:t.desc.slice(0,120)};})};
    if(page==='books')return {page:'读书会',books:DB.books.slice(0,12).map(function(b){return {title:b.title,status:b.status,progress:bookProgress(b)};}),notes:DB.readingNotes.slice(0,6).map(function(n){return n.title;})};
    return {page:'时事热点',items:DB.newsItems.slice(0,12).map(function(n){return {title:n.title,category:n.category,summary:n.summary.slice(0,140)};})};
  }
  function aiErrorMessage(error){
    if(error&&error.name==='AbortError')return '请求超时（30 秒），请检查接口后重试。';
    if(error&&/^HTTP /.test(error.message)){const code=error.message.slice(5);return ({'401':'接口拒绝认证，请检查 API Key。','403':'接口拒绝访问，请检查权限。','404':'接口地址不存在，请确认完整的 /v1/chat/completions 地址。','429':'请求过于频繁，请稍后再试。'})[code]||('接口返回错误 '+code+'。');}
    if(error&&error.message==='non-json')return '接口没有返回 JSON，请确认其兼容 Chat Completions。';
    if(error&&error.message==='empty')return '接口返回为空，请检查模型与响应格式。';
    return '网络或 CORS 连接失败，请检查接口地址、浏览器网络和服务端跨域设置。';
  }
  async function requestAI(url,key,payload){
    const controller=new AbortController();const timer=setTimeout(function(){controller.abort();},30000);
    try{
      const response=await fetch(url,{method:'POST',headers:{'Content-Type':'application/json','Authorization':'Bearer '+key},body:JSON.stringify(payload),signal:controller.signal});
      if(!response.ok)throw new Error('HTTP '+response.status);
      const type=response.headers.get('content-type')||'';if(type.indexOf('json')===-1)throw new Error('non-json');
      const data=await response.json();const text=data&&data.choices&&data.choices[0]&&data.choices[0].message&&data.choices[0].message.content;
      if(!text||!String(text).trim())throw new Error('empty');return String(text).trim();
    }finally{clearTimeout(timer);}
  }
  askAI=async function(question){
    if(aiBusy||!question||!question.trim())return;
    const q=question.trim().slice(0,2000);addChatMsg(q,'user');const input=$('#chatInput');if(input)input.value='';
    const url=DB.settings.aiUrl||'',key=getAiKey();
    if(!(DB.settings.aiEnabled&&url&&key)){setTimeout(function(){addChatMsg(localAIReply(q),'bot');},180);return;}
    aiBusy=true;const send=$('#chatSend');if(send)send.disabled=true;
    try{
      const system='你是小羊咩咩个人工作台的助手。只能基于提供的当前栏目数据回答，不得编造新闻、任务、书籍或状态；只提供建议和回答，不得自动修改工作台数据。请用简洁中文回答。当前上下文：'+JSON.stringify(contextForPage()).slice(0,9000);
      const answer=await requestAI(url,key,{model:DB.settings.aiModel||'gpt-4o-mini',messages:[{role:'system',content:system},{role:'user',content:q}]});
      aiFail=false;DB.settings.aiTestOk=true;saveSoon();updateAiMode();addChatMsg(answer,'bot');
    }catch(error){aiFail=true;updateAiMode();addChatMsg('（'+aiErrorMessage(error)+'，已使用本地助手。）','bot');addChatMsg(localAIReply(q),'bot');}
    finally{aiBusy=false;if(send)send.disabled=false;}
  };
  aiModeOnline=function(){return !!(DB.settings.aiEnabled&&DB.settings.aiUrl&&getAiKey()&&DB.settings.aiTestOk&&!aiFail);};
  aiStatusText=function(){const configured=!!(DB.settings.aiEnabled&&DB.settings.aiUrl&&getAiKey());if(configured&&aiFail)return '连接失败，已切回本地助手模式';if(configured&&DB.settings.aiTestOk)return 'AI 在线';return '本地助手模式';};
  aiWelcome=function(){const body=$('#chatBody');if(!body)return;body.innerHTML='<div class="af-welcome"><img src="'+ASSETS.ai+'" alt=""><div class="aw-t">我是小羊咩咩助手</div><div class="aw-d">当前为「'+aiStatusText()+'」。我可以基于当前栏目整理计划、总结本地记录和提供建议，不会自动改动你的数据。</div></div>';};

  function focusables(container){return Array.from(container.querySelectorAll('button:not([disabled]),input:not([disabled]),textarea:not([disabled]),select:not([disabled]),[tabindex]:not([tabindex="-1"])')).filter(function(el){return el.offsetParent!==null;});}
  openModal=function(title,body,foot){lastFocus=document.activeElement;legacy.openModal(title,body,foot);const mask=$('#mask');mask.setAttribute('role','dialog');mask.setAttribute('aria-modal','true');mask.setAttribute('aria-labelledby','mTitle');setTimeout(function(){const first=focusables(mask)[0];if(first)first.focus();},0);};
  closeModal=function(){legacy.closeModal();if(lastFocus&&lastFocus.focus)lastFocus.focus();lastFocus=null;};
  function installFocusTrap(){
    document.addEventListener('keydown',function(e){
      const active=['#mask','#setPanel','#aiFull'].map(function(selector){return $(selector);}).find(function(el){return el&&((el.id==='setPanel'&&el.classList.contains('open'))||(el.id!=='setPanel'&&!el.classList.contains('hidden')));});
      if(e.key==='Escape'&&active){if(active.id==='aiFull')closeAI();else if(active.id==='setPanel')closeSettings();else closeModal();e.preventDefault();return;}
      if(e.key!=='Tab'||!active)return;const list=focusables(active);if(!list.length)return;const first=list[0],last=list[list.length-1];if(e.shiftKey&&document.activeElement===first){last.focus();e.preventDefault();}else if(!e.shiftKey&&document.activeElement===last){first.focus();e.preventDefault();}
    },true);
  }
  function closeSettings(){const panel=$('#setPanel');panel.classList.remove('open');panel.setAttribute('aria-hidden','true');if(lastFocus&&lastFocus.focus)lastFocus.focus();lastFocus=null;}
  function openSettingsEnhanced(){
    lastFocus=document.activeElement;const panel=$('#setPanel');$('#setUserName').value=DB.settings.userName||'';$('#setWeather').value=DB.settings.weather||'多云 24°C';$('#aiEnabled').checked=!!DB.settings.aiEnabled;$('#aiUrl').value=DB.settings.aiUrl||'';$('#aiModel').value=DB.settings.aiModel||'';$('#aiKey').value='';$('#aiKey').placeholder=getAiKey()?'已配置，留空表示不修改':'API Key';$('#aiKeyState').textContent=getAiKey()?'已配置，留空表示不修改':'未配置';updateStorageInfo();panel.classList.add('open');panel.setAttribute('aria-modal','true');panel.setAttribute('aria-hidden','false');setTimeout(function(){$('#setUserName').focus();},0);
  }
  function clearScope(){
    let targets=[],title='',message='',action=function(){};
    if(page==='daily'){targets=DB.dailyPlans.filter(function(t){return t.date===selDate;});title='清空当前日期任务';message='将清空 '+fmtDateCN(selDate)+' 的 '+targets.length+' 项任务，其他日期任务不会受到影响。';action=function(){const ids=new Set(targets.map(function(t){return t.id;}));DB.dailyPlans=DB.dailyPlans.filter(function(t){return !ids.has(t.id);});DB.weeklySummaries=DB.weeklySummaries.filter(function(s){return !(s.type==='dailyReview'&&s.date===selDate);});};}
    else if(page==='todo'){targets=DB.dailyPlans.filter(taskVisibleInTodo);title='清空待办事项';message='将清空当前筛选范围内的 '+targets.length+' 项待办；不在当前范围内的任务不会受到影响。';action=function(){const ids=new Set(targets.map(function(t){return t.id;}));DB.dailyPlans=DB.dailyPlans.filter(function(t){return !ids.has(t.id);});};}
    else if(page==='weekly'){title='清空本周复盘';message='只清空本周复盘和总结表单内容，不会删除任何周任务。';action=function(){DB.weeklySummaries=DB.weeklySummaries.filter(function(s){return !(s.type==='weekReview'&&s.weekStart===weekKey());});};}
    else if(page==='tips'){title='清空 AI 技巧';message='将清空 '+DB.aiTips.length+' 条 AI 技巧。';action=function(){DB.aiTips=[];};}
    else if(page==='books'){title='清空读书会';message='将清空书籍、笔记和金句。';action=function(){DB.books=[];DB.readingNotes=[];DB.quotes=[];};}
    else {title='清空时事热点';message='将清空 '+DB.newsItems.length+' 条热点及其本地解读。';action=function(){DB.newsItems=[];DB.aiReads=[];};}
    confirmDialog(title,message+' 系统会先创建不含 API Key 的内部备份。','清空',true,function(){makeBackup(title+'前自动备份');action();saveData();renderPage();updateStorageInfo();toast('已按当前范围清空','success');});
  }
  function setupSettings(){
    const old=$('#setPanel');const fresh=old.cloneNode(true);old.replaceWith(fresh);fresh.setAttribute('role','dialog');fresh.setAttribute('aria-labelledby','settingsTitle');fresh.querySelector('.m-title').id='settingsTitle';fresh.setAttribute('aria-hidden','true');
    const aiBlock=$('#aiKey').closest('.set-item');aiBlock.querySelector('.warn-box').innerHTML='仅支持 OpenAI Chat Completions 兼容接口。请输入完整的 /v1/chat/completions 地址。API Key 从业务数据库中分离，内部备份和导出不包含真实密钥。';$('#aiUrl').placeholder='https://your-domain.com/v1/chat/completions';
    $('#aiModel').insertAdjacentHTML('afterend','<div class="settings-key-state" id="aiKeyState"></div><button class="btn btn-s btn-sm" id="clearAiKey" type="button">清除密钥</button><button class="btn btn-s btn-sm" id="reminderPerm" type="button">启用浏览器提醒</button><div class="reminder-note">页面保持打开时可显示应用内提醒；系统通知是否可用取决于浏览器和运行环境。</div>');
    $('#setBtn').setAttribute('aria-label','打开设置');$('#setClose').setAttribute('aria-label','保存设置并关闭');
    $('#setBtn').onclick=openSettingsEnhanced;
    $('#setClose').onclick=function(){const newKey=$('#aiKey').value.trim();DB.settings.userName=$('#setUserName').value.trim()||'小羊咩咩';DB.settings.weather=$('#setWeather').value.trim()||'多云 24°C';DB.settings.aiEnabled=$('#aiEnabled').checked;DB.settings.aiUrl=$('#aiUrl').value.trim();DB.settings.aiModel=$('#aiModel').value.trim();if(newKey)setAiKey(newKey);DB.settings.aiKeyConfigured=!!getAiKey();DB.settings.aiTestOk=false;aiFail=false;saveData();$('#userName').textContent=DB.settings.userName;$('#weatherNow').textContent=DB.settings.weather;updateAiMode();closeSettings();toast('设置已保存','success');};
    $('#clearAiKey').onclick=function(){confirmDialog('清除 API Key','确定清除当前浏览器中隔离保存的 API Key 吗？此操作不可撤销。','清除',true,function(){setAiKey('');DB.settings.aiKeyConfigured=false;DB.settings.aiTestOk=false;saveData();$('#aiKey').value='';$('#aiKey').placeholder='API Key';$('#aiKeyState').textContent='未配置';updateAiMode();toast('API Key 已清除','success');});};
    $('#reminderPerm').onclick=async function(){if(!('Notification'in window)){toast('当前浏览器不支持系统通知，仍会显示应用内提醒','error');return;}const result=await Notification.requestPermission();toast(result==='granted'?'浏览器提醒已启用':'未授予系统通知权限，仍会显示应用内提醒',result==='granted'?'success':'error');};
    $('#aiTest').onclick=async function(){const url=$('#aiUrl').value.trim(),key=$('#aiKey').value.trim()||getAiKey();if(!url||!key){toast('请先填写完整 API 地址和 Key','error');return;}toast('正在测试连接……');try{await requestAI(url,key,{model:$('#aiModel').value.trim()||'gpt-4o-mini',messages:[{role:'user',content:'请只回复“ok”。'}],max_tokens:5});DB.settings.aiTestOk=true;aiFail=false;updateAiMode();toast('连接成功，AI 接口可用','success');}catch(error){DB.settings.aiTestOk=false;aiFail=true;updateAiMode();toast(aiErrorMessage(error),'error');}};
    fresh.addEventListener('click',function(e){const item=e.target.closest('.set-item[data-set]');if(!item)return;const act=item.dataset.set;if(act==='save'){saveData();updateStorageInfo();toast('已保存','success');}else if(act==='backup'){makeBackup('手动备份');updateStorageInfo();toast('已创建不含 API Key 的内部备份','success');}else if(act==='export'){exportAll();}else if(act==='import')$('#fileInput').click();else if(act==='clearPage')clearScope();else if(act==='backups')openBackupMgr();else if(act==='clearDemo')clearDemoData();else if(act==='reset'){confirmDialog('重置全部数据','将清空所有业务数据和当前 API Key，并先创建不含 API Key 的内部备份。','重置',true,function(){makeBackup('重置全部数据前自动备份');const keep=DB.backups;DB=clone(DEFAULT_DATA);DB.backups=keep;setAiKey('');saveData();initHeader();go('daily');closeSettings();toast('已重置','success');});}});
  }
  openBackupMgr=function(){
    const list=DB.backups;openModal('备份管理',list.length?list.map(function(b){return '<div class="set-item no-click" style="margin-bottom:.6rem"><div style="flex:1"><div class="set-l">'+esc(b.reason)+'</div><div class="set-d">'+fmtDT(b.createdAt)+' · 任务 '+(b.counts?b.counts.dailyPlans:0)+'</div></div><div style="display:flex;gap:.3rem"><button class="btn btn-s btn-sm" data-backup="restore" data-id="'+b.id+'">恢复</button><button class="btn btn-s btn-sm" data-backup="export" data-id="'+b.id+'">导出</button></div></div>';}).join(''):'<div class="empty"><div class="empty-d">暂无内部备份</div></div>','<button class="btn btn-s" id="mCancel">关闭</button>');$('#mCancel').onclick=closeModal;$('#mBody').onclick=function(e){const button=e.target.closest('[data-backup]');if(!button)return;const backup=DB.backups.find(function(b){return b.id===button.dataset.id;});if(!backup)return;if(button.dataset.backup==='export'){downloadJSON({app:'小羊咩咩个人工作台',version:backup.version,exportedAt:nowISO(),data:stripSecrets(backup.data)},'小羊咩咩工作台备份_'+backup.createdAt.slice(0,10)+'.json');toast('备份已导出','success');}else{confirmDialog('恢复备份','将恢复这份业务数据，隔离保存的 API Key 不会被导入或覆盖。','恢复',true,function(){makeBackup('恢复备份前自动备份');const keep=DB.backups;hydrate(backup.data);DB.backups=keep;saveData();go(DB.settings.activePage||'daily');initHeader();toast('备份已恢复','success');});}};};

  function setupAssistant(){
    const old=$('#robot');const button=document.createElement('button');button.type='button';button.id='robot';button.className='robot robot-shell';button.title='和小羊助手聊聊';button.setAttribute('aria-label','打开小羊咩咩助手');button.innerHTML='<span class="robot-inner"><img src="'+ASSETS.avatar+'" alt=""></span><span class="r-badge hidden" id="rBadge">1</span>';old.replaceWith(button);button.onclick=function(){lastFocus=button;openAI();};
    const ai=$('#aiFull');ai.setAttribute('aria-modal','true');ai.setAttribute('aria-labelledby','aiTitle');$('.ai-name').id='aiTitle';$('#aiClose').setAttribute('aria-label','关闭助手');$('#aiMin').setAttribute('aria-label','最小化助手');$('#chatSend').setAttribute('aria-label','发送消息');$('#chatSend').onclick=function(){askAI($('#chatInput').value);};$('#chatInput').onkeydown=function(e){if(e.key==='Enter'&&!e.shiftKey){e.preventDefault();askAI(this.value);}};$('#aiClose').onclick=closeAI;$('#aiMin').onclick=closeAI;
  }
  openAI=function(){const ai=$('#aiFull');lastFocus=document.activeElement;ai.classList.remove('hidden');ai.setAttribute('aria-hidden','false');document.body.style.overflow='hidden';$('#afPage').textContent='当前栏目：'+PAGES[page];updateAiMode();renderQuick();if(!$('#chatBody').querySelector('.msg'))aiWelcome();setTimeout(function(){$('#chatInput').focus();},0);};
  closeAI=function(){const ai=$('#aiFull');ai.classList.add('hidden');ai.setAttribute('aria-hidden','true');document.body.style.overflow='';if(lastFocus&&lastFocus.focus)lastFocus.focus();lastFocus=null;};

  function improveStaticControls(){
    $('#menuBtn').setAttribute('aria-label','打开导航菜单');$('#setBtn').setAttribute('aria-label','打开设置');$('#mClose').setAttribute('aria-label','关闭对话框');
    $('#mask').setAttribute('role','dialog');$('#mask').setAttribute('aria-modal','true');$('#mask').setAttribute('aria-labelledby','mTitle');
    updateSidebarProgress();convertNav();setupSettings();setupAssistant();installFocusTrap();setupReminders();
  }
  improveStaticControls();
  renderPage();
})();
