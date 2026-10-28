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
