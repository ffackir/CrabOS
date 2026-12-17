<!doctype html>
<html lang="ru"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>CrabOS · SeAT</title>
<style>
*{box-sizing:border-box}body{margin:0;background:#09111b;color:#eaf4fa;font:14px/1.5 "Segoe UI",sans-serif;font-variant-numeric:tabular-nums;color-scheme:dark}
main{max-width:1080px;padding:20px;margin:auto}header,nav,.row{display:flex;align-items:center;gap:10px;flex-wrap:wrap}
header{justify-content:space-between}h1{font-size:25px;margin:0}a,b{color:#69e8cf}small,p{color:#a5bdd1}
button,select{background:#192838;color:inherit;padding:8px 12px;border:1px solid #2e465d;border-radius:6px;cursor:pointer;font:inherit}
button[aria-pressed=true]{color:#71efda;background:#103334;border-color:#368a80}
nav{margin:18px 0 12px}.cards{display:grid;grid-template-columns:repeat(auto-fit,minmax(175px,1fr));gap:10px;margin:14px 0}
article,.scroll{background:#121e2c;border:1px solid #25394c;border-radius:10px;padding:14px}strong{display:block;font-size:18px}
.scroll{overflow:auto;max-height:58vh;padding:0}table{width:100%;border-collapse:collapse;white-space:nowrap}td,th{text-align:left;padding:9px 14px;border-bottom:1px solid #273747}th{position:sticky;top:0;background:#192838}td:last-child,th:last-child{text-align:right;color:#69e8cf}tr:hover{background:#182c3f}
#plex input{background:#192838;color:inherit;padding:7px;border:1px solid #39536b;border-radius:6px;max-width:100%}
#plex input[type=checkbox]{accent-color:#69e8cf}
#deadlines>div{display:flex;align-items:center;justify-content:space-between;gap:8px;flex-wrap:wrap;border-bottom:1px solid #273747;padding:6px 0}
#plexGoal{color:#69e8cf;font-size:17px}
nav a{border:1px solid #368a80;padding:7px 12px;border-radius:6px;text-decoration:none}
nav a.active{background:#103334}
</style><main>
<header><h1>CrabOS <small> / SeAT</small></h1><a href="/unified">Вернуться на портал</a></header>
<p>Последнее обновление записи дохода в SeAT · {{ $last ?: 'нет данных за 30 дней' }} UTC</p>
<nav><button data-tab="rat">Крабство</button><button data-tab="sales">Продажи</button><button data-tab="days">По дням</button><button data-tab="wallet">Кошельки</button><a href="/crabos?tab=plex" id="plexLink">Осталось на PLEX</a></nav>
<section id="plex" hidden>
<div class="row"><label>PLEX за 3 месяца на аккаунт <input id="units" type="number" min="1" max="100000" value="1200"></label>
<button onclick="location.reload()">Обновить</button></div>
<p id="quote"></p>
<div id="summary" class="cards"></div>
<article><strong id="plexGoal"></strong><p id="plan"></p></article>
<p>Выберите одного пилота на оплачиваемый аккаунт и дату окончания Omega. План учитывает все положительные кошельки привязанных пилотов. Настройки сохраняются в этом браузере.</p>
<div id="deadlines"></div>
</section>
<section id="ledger">
<div class="row"><select aria-label="Пилот" id="pilot"><option value="">Все пилоты</option>
@foreach($balances as $item)<option value="{{ $item->character_id }}">{{ $item->name }}</option>@endforeach
</select><select id="range" aria-label="Период"><option value="1">Сегодня с ДТ</option><option value="7">7 дней</option><option value="30">30 дней</option></select>
<button onclick="location.reload()">Обновить из SeAT</button></div>
<div class="cards" id="cards"></div><p id="note"></p>
<div class="scroll"><table><thead id="head"></thead><tbody id="rows"></tbody></table></div>
</section>
<p>Игровой день начинается в 11:00 UTC. Учитываются поступления до вычета расходов. Переводы между своими пилотами исключены. Данные могут запаздывать.</p>
</main><script>
const events=@json($events), pilots=@json($balances), now=@json($now);
const el=id=>document.getElementById(id);
const fmt=n=>Number(n).toLocaleString('ru-RU',{maximumFractionDigits:2})+' ISK';
const labels={bounty_prizes:'Баунти',ess_escrow_transfer:'ESS',market_transaction:'Рынок',contract_price:'Контракты',player_donation:'Переводы'};
const names=new Map(pilots.map(p=>[String(p.character_id),p.name]));
const day=86400000,dt=11*3600000, today=Math.floor((now-dt)/day)*day+dt;
let mode='rat';
const book=@json($book), account=@json($account);
const storageKey='crabos-plex-v1-'+account;
let prefs={};
try{prefs=JSON.parse(localStorage.getItem(storageKey))||{}}catch{}
function plexCost(q){
 let total=0;
 for(const [price,volume] of book.orders||[]){
  const take=Math.min(q,volume);
  total+=take*price;q-=take;
  if(!q)return Math.round(total*100)/100;
 }
 return null;
}
function renderPlex(){
 const summary=el('summary'),goal=el('plexGoal'),plan=el('plan');
 summary.replaceChildren();plan.textContent='';
 const chosen=pilots.filter(p=>prefs[p.character_id]?.on);
 const units=Number(el('units').value);
 const funds=pilots.reduce((a,p)=>a+Math.max(0,Number(p.balance)),0);
 const earned=events.reduce((a,e)=>a+(['bounty_prizes','ess_escrow_transfer'].includes(e.ref_type)&&Date.parse(e.stamp.replace(' ','T')+':00Z')>=today?Number(e.isk):0),0);
 function item(title,value){
  const box=document.createElement('article'),label=document.createElement('small'),amount=document.createElement('strong');
  label.textContent=title;amount.textContent=value;box.append(label,amount);summary.append(box);
 }
 item('Кошельки SeAT',fmt(funds));item('Баунти + ESS с ДТ',fmt(earned));
 if(!book.orders?.length){goal.textContent='Нет цен ESI для Jita 4-4. Повторите через 5 минут.';return}
 if(!chosen.length){goal.textContent='Выберите пилотов для продления Omega.';return}
 if(!Number.isInteger(units)||units<1||units>100000){goal.textContent='Укажите количество PLEX от 1 до 100 000.';return}
 const q=units*chosen.length,cost=plexCost(q);
 if(cost===null){goal.textContent='В Jita 4-4 недостаточно ордеров для покупки '+q+' PLEX.';return}
 item('Стоимость '+q+' PLEX',fmt(cost));
 if(pilots.some(p=>p.balance==null)){goal.textContent='Не все балансы загружены в SeAT. Проверьте вкладку «Кошельки».';return}
 item('Осталось на всех',fmt(Math.max(0,cost-funds)));
 const dates=chosen.map(p=>Date.parse(prefs[p.character_id].date+'T11:00:00Z')).sort((a,b)=>a-b);
 if(!dates.every(Number.isFinite)){goal.textContent='Укажите даты окончания Omega для выбранных пилотов.';return}
 let target=0;
 dates.forEach((date,i)=>{
  const need=plexCost((i+1)*units),days=Math.max(1,(date-today)/day);
  target=Math.max(target,Math.ceil((need-funds+earned)/days));
 });
 const first=dates.filter(d=>d===dates[0]).length;
 item('Ближайший срок · '+new Date(dates[0]).toISOString().slice(0,10),fmt(Math.max(0,plexCost(first*units)-funds)));
 goal.textContent='План на день · '+fmt(target)+(earned>target?' · Сверх плана +'+fmt(earned-target):' · Осталось '+fmt(target-earned));
 const due=dates.filter(d=>d<=today).length;
 plan.textContent=(due?'Срок уже наступил. Не хватает '+fmt(Math.max(0,plexCost(due*units)-funds))+'. ':'')+'Расчёт до ДТ каждой даты. После продления обновите дату Omega.';
}
function setupPlex(){
 el('quote').textContent=book.orders?.length?'Jita 4-4 · от '+fmt(book.orders[0][0])+' за PLEX · ESI '+book.time+' UTC · кеш 5 мин':'';
 function save(){renderPlex();try{localStorage.setItem(storageKey,JSON.stringify(prefs))}catch{el('plan').textContent+=' Настройки не сохранены.'}}
 el('units').value=prefs.units??1200;
 el('units').oninput=()=>{prefs.units=el('units').value;save()};
 for(const p of pilots){
  const entry=prefs[p.character_id]??={on:false,date:''};
  const wrap=document.createElement('div'),label=document.createElement('label'),check=document.createElement('input'),date=document.createElement('input');
  check.type='checkbox';check.checked=entry.on;date.type='date';date.value=entry.date;date.setAttribute('aria-label','Omega до — '+p.name);
  check.onchange=()=>{entry.on=check.checked;save()};
  date.onchange=()=>{entry.date=date.value;save()};
  label.append(check,' '+p.name+' · '+(p.balance==null?'нет баланса':fmt(p.balance)));wrap.append(label,date);el('deadlines').append(wrap);
 }
 renderPlex();
}
function row(parent,values,tag='td'){
 const tr=document.createElement('tr');
 for(const v of values){const td=document.createElement(tag);td.textContent=v;tr.append(td)}
 el(parent).append(tr);
}
function card(label,value){
 const box=document.createElement('article'),title=document.createElement('small'),sum=document.createElement('strong');
 title.textContent=label;sum.textContent=fmt(value);box.append(title,sum);el('cards').append(box);
}
function draw(){
 const selected=p=>!el('pilot').value||String(p.character_id)===el('pilot').value;
 const n=Number(el('range').value),start=today-(n-1)*day;
 document.querySelectorAll('[data-tab]').forEach(b=>b.setAttribute('aria-pressed',String(mode===b.dataset.tab)));
 el('range').hidden=mode==='wallet';
 for(const id of ['cards','head','rows']) el(id).replaceChildren();
 el('note').textContent='';
 if(mode==='wallet'){
   row('head',['Пилот','Обновлено UTC','Баланс'],'th');
   let total=0;
   for(const p of pilots.filter(selected)){
     total+=Math.max(0,Number(p.balance));
     row('rows',[p.name,p.updated_at||'—',p.balance==null?'Нет данных':fmt(p.balance)]);
   }
   card('Без отрицательных балансов',total);
 }else{
   const keys=Object.keys(labels), totals=keys.map(()=>0);
   const days=Array.from({length:n},()=>[0,0,0,0,0]);
   const daily=mode==='days',sales=mode==='sales';
   row('head',daily?['Дата ДТ','Баунти + ESS','Продажи','Переводы','Всего']:['Время UTC','Пилот','Источник','Сумма'],'th');
   for(const e of events){
     const time=Date.parse(e.stamp.replace(' ','T')+':00Z'),i=keys.indexOf(e.ref_type);
     if(!selected(e)||time<start||i<0||(!daily&&sales!==(i>=2)))continue;
     const a=Number(e.isk);totals[i]+=a;
     days[Math.floor((today+day-1-time)/day)][i]+=a;
     if(!daily)row('rows',[e.stamp,names.get(String(e.character_id)),labels[e.ref_type],fmt(a)]);
   }
   if(daily)days.forEach(([b,e,m,c,p],i)=>row('rows',[new Date(today-i*day).toISOString().slice(0,10),fmt(b+e),fmt(m+c),fmt(p),fmt(b+e+m+c+p)]));
   if(daily){card('Крабство',totals[0]+totals[1]);card('Продажи',totals[2]+totals[3]);card('Переводы',totals[4])}
   else keys.forEach((k,i)=>{if(sales===(i>=2))card(labels[k],totals[i])});
   card('Итого',totals.reduce((a,b)=>a+b,0));
   if(!daily)el('note').textContent='Начисления сгруппированы по минуте, пилоту и источнику.';
 }
 if(!pilots.length)el('note').textContent='Подключите персонажей в SeAT.';
 else if(!el('rows').children.length)el('note').textContent='За этот период записей в SeAT нет.';
}
document.querySelectorAll('[data-tab]').forEach(b=>b.onclick=()=>{
 mode=b.dataset.tab;el('ledger').hidden=false;el('plex').hidden=true;el('plexLink').classList.remove('active');
 history.replaceState(null,'','/crabos');draw();
});
el('range').onchange=el('pilot').onchange=draw;
if(new URLSearchParams(location.search).get('tab')==='plex'){
 el('ledger').hidden=true;el('plex').hidden=false;el('plexLink').classList.add('active');setupPlex();
}else draw();
</script></html>
