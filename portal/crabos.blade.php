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
</style><main>
<header><h1>CrabOS <small> / SeAT</small></h1><a href="/unified">Вернуться на портал</a></header>
<p>Последнее обновление записи дохода в SeAT · {{ $last ?: 'нет данных за 30 дней' }} UTC</p>
<nav><button data-tab="rat">Крабство</button><button data-tab="sales">Продажи</button><button data-tab="days">По дням</button><button data-tab="wallet">Кошельки</button></nav>
<div class="row"><select aria-label="Пилот" id="pilot"><option value="">Все пилоты</option>
@foreach($balances as $item)<option value="{{ $item->character_id }}">{{ $item->name }}</option>@endforeach
</select><select id="range" aria-label="Период"><option value="1">Сегодня с ДТ</option><option value="7">7 дней</option><option value="30">30 дней</option></select>
<button onclick="location.reload()">Обновить из SeAT</button></div>
<div class="cards" id="cards"></div><p id="note"></p>
<div class="scroll"><table><thead id="head"></thead><tbody id="rows"></tbody></table></div>
<p>Игровой день начинается в 11:00 UTC. Учитываются поступления до вычета расходов. Переводы между своими пилотами исключены. Данные могут запаздывать.</p>
</main><script>
const events=@json($events), pilots=@json($balances), now=@json($now);
const el=id=>document.getElementById(id);
const fmt=n=>Number(n).toLocaleString('ru-RU',{maximumFractionDigits:2})+' ISK';
const labels={bounty_prizes:'Баунти',ess_escrow_transfer:'ESS',market_transaction:'Рынок',contract_price:'Контракты',player_donation:'Переводы'};
const names=new Map(pilots.map(p=>[String(p.character_id),p.name]));
const day=86400000,dt=11*3600000, today=Math.floor((now-dt)/day)*day+dt;
let mode='rat';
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
document.querySelectorAll('[data-tab]').forEach(b=>b.onclick=()=>{mode=b.dataset.tab;draw()});
el('range').onchange=el('pilot').onchange=draw;
draw();
</script></html>
