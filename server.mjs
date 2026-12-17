import http from 'node:http';
import {siteStats} from './sites.mjs';
import fs from 'node:fs/promises';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { createHash, createPublicKey, randomBytes, verify } from 'node:crypto';

const port = Number(process.env.SMARTPACK_DESKTOP_TEST_PORT || 8427);
const origin = 'http://127.0.0.1:' + port;
const callback = origin + '/oauth/callback';
const issuer = 'https://login.eveonline.com';
const scope = 'esi-wallet.read_character_wallet.v1';
const miningScope = 'esi-industry.read_character_mining.v1';
const oreTypes = new Map(), miningCache = new WeakMap();
const esi = 'https://esi.evetech.net';
const esiHeaders = {'X-Compatibility-Date':'2025-12-16',Accept:'application/json'};
const pending = new Map(), pilots = new Map(), walletCache = new Map();
const pageUrl = new URL('index.html', import.meta.url);
let keys, overlayState = {}, overlayCommand = 0, overlayEnabled = false;
const vault = path.join(process.env.LOCALAPPDATA, 'SmartpackTimer', 'pilots.dpapi');
const windowSettings = path.join(path.dirname(vault), 'window.json');
let windowWrites = Promise.resolve();
let writes = Promise.resolve();
async function protect(input, decrypt = false) {
  const operation = decrypt ? 'Unprotect' : 'Protect';
  const script = 'Add-Type -AssemblyName System.Security; ' +
    '$inputBytes=[Convert]::FromBase64String([Console]::In.ReadToEnd()); ' +
    '$result=[System.Security.Cryptography.ProtectedData]::'+operation+
    '($inputBytes,$null,[System.Security.Cryptography.DataProtectionScope]::CurrentUser); ' +
    '[Console]::Write([Convert]::ToBase64String($result))';
  return new Promise((resolve,reject) => {
    const child = spawn('powershell.exe',['-NoProfile','-NonInteractive','-Command',"$ErrorActionPreference='Stop'; "+script],{windowsHide:true});
    let output = '';
    child.stdout.setEncoding('ascii').on('data', chunk => {output += chunk;});
    child.stderr.resume();
    child.once('error',reject);
    child.stdin.on('error',reject);
    child.once('close',code => {
      if (code === 0 && output) resolve(Buffer.from(output,'base64'));
      else reject(Error('Windows не удалось обработать сохранённые токены пилотов'));
    });
    child.stdin.end(input.toString('base64'));
  });
}
function savePilots() {
  const snapshot = [...pilots.values()].map(({id,name,clientId,scopes,refresh})=>({id,name,clientId,scopes,refresh}));
  const queued = writes.catch(()=>{}).then(async () => {
    await fs.mkdir(path.dirname(vault),{recursive:true});
    const temporary = vault+'.new';
    await fs.writeFile(temporary,await protect(Buffer.from(JSON.stringify(snapshot))));
    await fs.rename(temporary,vault);
  });
  writes = queued;
  return queued;
}
let vaultWarning = '';
try {
  const saved = await fs.readFile(vault);
  for (const pilot of JSON.parse((await protect(saved,true)).toString('utf8'))) {
    if (pilot.refresh && pilot.clientId && Array.isArray(pilot.scopes)) pilots.set(pilot.id,{...pilot,expires:0});
  }
} catch (error) {
  if (error.code !== 'ENOENT') vaultWarning = 'Windows не удалось прочитать сохранённый вход пилотов.';
}
async function request(url, options = {}) {
  const response = await fetch(url, { ...options, signal: AbortSignal.timeout(12000) });
  if (!response.ok) {
    const source = url.startsWith(issuer) ? 'EVE SSO' :
      url.includes('/wallet/') ? 'кошелёк ESI' : url.includes('/mining/') ? 'добыча ESI' : 'ESI';
    const body = await response.json().catch(() => null);
    if (source === 'EVE SSO' && body?.error === 'invalid_grant' && options.body?.get('grant_type') === 'refresh_token') {
      throw Error('EVE SSO · срок сохранённого входа истёк. Подключи пилота заново.');
    }
    const code = typeof body?.error === 'string' && /^[a-z_]{1,40}$/.test(body.error) ? ' · '+body.error : '';
    throw Error(source+' · HTTP '+response.status+code);
  }
  return response;
}
async function token(form, clientId) {
  const response = await request(issuer + '/v2/oauth/token', {
    method: 'POST',
    headers: {'Content-Type':'application/x-www-form-urlencoded'},
    body: new URLSearchParams({...form, client_id: clientId}),
  });
  const result = await response.json();
  const [header, payload, signature] = result.access_token.split('.');
  const decode = s => JSON.parse(Buffer.from(s, 'base64url'));
  const {kid, alg} = decode(header), claims = decode(payload);
  if (!keys?.some(k => k.kid === kid)) {
    keys = (await (await request(issuer + '/oauth/jwks')).json()).keys;
  }
  const key = keys.find(k => k.kid === kid && k.kty === 'RSA');
  if (alg !== 'RS256' || !key || !verify('RSA-SHA256', Buffer.from(header+'.'+payload), createPublicKey({key,format:'jwk'}), Buffer.from(signature,'base64url'))) throw Error('Подпись EVE SSO не прошла проверку');
  const scopes = Array.isArray(claims.scp) ? claims.scp : String(claims.scp ?? '').split(' ');
  const id = /^CHARACTER:EVE:(\d+)$/.exec(claims.sub)?.[1];
  if (!id || ![issuer, issuer+'/', 'login.eveonline.com'].includes(claims.iss) || !Array.isArray(claims.aud) || !claims.aud.includes(clientId) || !claims.aud.includes('EVE Online') || claims.exp*1000 <= Date.now() || !scopes.includes(scope)) throw Error('Токен EVE SSO не прошёл проверку');
  return {id,name:claims.name,clientId,scopes,access:result.access_token,refresh:result.refresh_token,expires:claims.exp*1000};
}
async function validPilot(pilot) {
  let fresh = pilot;
  if (fresh.expires - Date.now() < 60000) {
    pilot.refreshing ??= token({grant_type:'refresh_token',refresh_token:pilot.refresh},pilot.clientId).finally(() => { delete pilot.refreshing; });
    fresh = await pilot.refreshing;
    if (fresh.id !== pilot.id) throw Error('Изменился пилот токена');
    fresh.refresh ||= pilot.refresh;
    if (pilots.get(pilot.id) === pilot) {
      pilots.set(fresh.id,fresh);
      if (fresh.refresh !== pilot.refresh) await savePilots();
    }
  }
  return fresh;
}
let walletQueue = Promise.resolve();
let retryWalletAt = 0;
let walletDelay = 60000;
async function walletData(pilot, suffix='') {
  const key = pilot.id + '/' + suffix;
  const entry = walletCache.get(key) ?? {};
  if (entry.expires > Date.now()) return entry;
  if (entry.pending) return entry.pending;
  walletCache.set(key,entry);
  const refresh = async () => {
    try {
      if (Date.now() < retryWalletAt) throw Error('ESI ограничил частоту запросов');
      const current = pilots.get(pilot.id);
      if (!current) throw Error('Пилот отключён');
      const fresh = await validPilot(current);
      const response = await fetch(esi+'/characters/'+fresh.id+'/wallet/'+suffix,{
        headers:{...esiHeaders,Authorization:'Bearer '+fresh.access},signal:AbortSignal.timeout(12000)
      });
      if (response.status===429) {
        const retry = response.headers.get('retry-after');
        const wait = retry && /^\d+$/.test(retry) ? Number(retry)*1000 : Date.parse(retry)-Date.now();
        retryWalletAt = Date.now()+Math.max(1000,wait>0 ? wait : walletDelay);
        walletDelay = Math.min(walletDelay*2,900000);
        throw Error('ESI ограничил частоту запросов');
      }
      if (!response.ok) throw Error('Кошелёк ESI · HTTP '+response.status);
      const value = await response.json();
      if (suffix ? !Array.isArray(value) : !Number.isFinite(value)) throw Error('Некорректный ответ ESI');
      walletDelay=60000;
      entry.value=value;
      entry.pages=Number(response.headers.get('x-pages') || 1);
      entry.expires=Math.max(Date.now()+60000,Date.parse(response.headers.get('expires')) || 0);
      entry.stale=false;
      return entry;
    } catch (error) {
      if (entry.value===undefined || retryWalletAt<=Date.now()) throw error;
      entry.stale=true;
      entry.expires=retryWalletAt;
      return entry;
    } finally {delete entry.pending;}
  };
  entry.pending=walletQueue.then(refresh);
  walletQueue=entry.pending.catch(()=>{}).then(()=>{
    if (Date.now()>=retryWalletAt) return new Promise(resolve=>setTimeout(resolve,250));
  });
  return entry.pending;
}
function externalDonation(row,recipient,watched) {
  const other=[row.first_party_id,row.second_party_id]
    .filter(id=>id>0 && String(id)!==String(recipient));
  return other.length>0 && other.every(id=>!watched.has(String(id)));
}
async function journal(pilot, since) {
  const entries = [];
  let pages = 1, complete = false;
  for (let n=1; n<=Math.min(pages,10); n++) {
    const page = await walletData(pilot,'journal/?page='+n);
    pages = page.pages;
    const rows = page.value;
    if (!Array.isArray(rows)) throw Error('Неожиданный ответ ESI');
    for (const row of rows) {
      if (typeof row.ref_type === 'string' && row.amount>0 && Date.parse(row.date)>=since) {
        if(row.ref_type==='player_donation' && !externalDonation(row,pilot.id,pilots)) continue;
        entries.push({id:String(row.id),date:row.date,kind:row.ref_type,amount:row.amount});
      }
    }
    if (!rows.length || rows.some(row=>Date.parse(row.date)<since) || n===pages) { complete=true; break; }
  }
  return {id:pilot.id,name:pilot.name,entries:[...new Map(entries.map(row=>[row.id,row])).values()],complete};
}
async function miningRows(pilot) {
  const fresh = await validPilot(pilot);
  if (!fresh.scopes.includes(miningScope)) throw Error('Нужно подключить пилота с доступом к журналу добычи');
  const cached = miningCache.get(fresh);
  if (cached?.expires > Date.now()) return cached.rows;
  const rows = [];
  let pages = 1;
  for (let page = 1; page <= pages; page++) {
    const response = await request(esi+'/characters/'+fresh.id+'/mining/?page='+page, {
      headers:{...esiHeaders,Authorization:'Bearer '+fresh.access},
    });
    pages = Number(response.headers.get('x-pages') || 1);
    rows.push(...await response.json());
  }
  miningCache.set(fresh,{rows,expires:Date.now()+60000});
  return rows;
}
async function oreType(id) {
  if (!oreTypes.has(id)) {
    const lookup = (async () => {
      const response = await request(esi+'/universe/types/'+id+'/', {
        headers:{...esiHeaders,'Accept-Language':'ru'},
      });
      const type = await response.json();
      return {name:type.name,volume:type.volume};
    })().catch(() => {
      oreTypes.delete(id);
      return {name:'Тип '+id,volume:null};
    });
    oreTypes.set(id,lookup);
  }
  return oreTypes.get(id);
}
async function miningReport(from, to) {
  const groups = new Map(), errors = [];
  for (const pilot of pilots.values()) {
    try {
      for (const row of await miningRows(pilot)) {
        if (row.date < from || row.date > to) continue;
        const group = groups.get(row.type_id) ?? {quantity:0,pilots:new Map()};
        group.quantity += row.quantity;
        const entry = group.pilots.get(pilot.id) ?? {name:pilot.name,quantity:0};
        entry.quantity += row.quantity;
        group.pilots.set(pilot.id,entry);
        groups.set(row.type_id,group);
      }
    } catch (error) { errors.push(pilot.name+' · '+error.message); }
  }
  const ores = await Promise.all([...groups].map(async ([id,group]) => {
    const type = await oreType(id);
    return {id,name:type.name,quantity:group.quantity,
      volume:Number.isFinite(type.volume) ? type.volume*group.quantity : null,
      pilots:[...group.pilots.values()].sort((a,b)=>b.quantity-a.quantity)};
  }));
  return {ores,errors,pilotCount:pilots.size};
}
async function balanceReport() {
  const connected = [...pilots.values()];
  const balances = await Promise.allSettled(connected.map(async pilot => {
    const balance = (await walletData(pilot)).value;
    if (!Number.isFinite(balance)) throw Error('Некорректный баланс ESI');
    return balance;
  }));
  let total = 0, count = 0;
  for (const result of balances) {
    if (result.status !== 'fulfilled') continue;
    total += Math.max(0,result.value);
    count++;
  }
  return {total,count,connected:connected.length};
}
let overlayConfig = {ids:[],start:null,end:null,anchors:{},plan:{}};
let book, pendingBook;
async function plexBook() {
  if (book && Date.now()-book.time < 300000) return book;
  if (pendingBook) return pendingBook;
  pendingBook = (async () => {
    const orders = [];
    let pages = 1;
    for (let page=1; page<=pages; page++) {
      const response = await request(esi+'/markets/19000001/orders/?order_type=sell&type_id=44992&page='+page,{headers:esiHeaders});
      pages = Number(response.headers.get('x-pages') || 1);
      for (const order of await response.json()) {
        if (order.location_id === 60003760 && !order.is_buy_order && order.volume_remain > 0) orders.push(order);
      }
    }
    if (!orders.length) throw Error('Нет ордеров в Жите');
    book = {orders:orders.sort((a,b)=>a.price-b.price),time:Date.now()};
    return book;
  })();
  try {return await pendingBook;} finally {pendingBook=null;}
}
const dayMs=86400000;
const downtimeMs=11*3600000;
function eveDayStart(time) {
  return Math.floor((time-downtimeMs)/dayMs)*dayMs+downtimeMs;
}
const goalFile=path.join(path.dirname(vault),'daily-goals.json');
let goals={}, goalWarning='', goalWrites=Promise.resolve();
if (port===8427) {
  try {
    goals=JSON.parse(await fs.readFile(goalFile,'utf8'));
    if (!goals || Array.isArray(goals) || typeof goals!=='object') throw Error();
  } catch(e) {
    goals={};
    if(e.code!=='ENOENT') goalWarning='Не удалось прочитать планы. Запись отключена.';
  }
}
function currentProgress() {
  const now=Date.now(), s=overlayState;
  const daily=s.today===eveDayStart(now) ? s.daily : null;
  const plex=plexProgress(overlayConfig.plan,{total:s.total,count:s.balanceCount,connected:s.balanceConnected},daily,now);
  if(port===8427 && !goalWarning && now>=retryWalletAt && Number.isFinite(plex.goal) && goals[s.today]!==plex.goal) {
    goals[s.today]=plex.goal;
    const snapshot=JSON.stringify(goals);
    goalWrites=goalWrites.then(async()=>{
      await fs.mkdir(path.dirname(goalFile),{recursive:true});
      await fs.writeFile(goalFile+'.new',snapshot);
      await fs.rename(goalFile+'.new',goalFile);
    }).catch(()=>{goalWarning='Ошибка сохранения дневных планов.';});
  }
  return plex;
}
function dailyHistory(results,since,now) {
  const days=new Map();
  for(let day=eveDayStart(now);day>=since;day-=dayMs)
    days.set(day,{day,goal:goals[day]??null,earned:0});
  for(const pilot of results) for(const entry of pilot.entries??[]) {
    if(!['bounty_prizes','ess_escrow_transfer'].includes(entry.kind)) continue;
    const time=Date.parse(entry.date), row=days.get(eveDayStart(time));
    if(row && time<=now) row.earned+=entry.amount;
  }
  return [...days.values()];
}
function plexCost(quantity) {
  if (!Number.isSafeInteger(quantity) || quantity<=0) return null;
  let left = quantity, cost = 0;
  for (const order of book?.orders ?? []) {
    const take = Math.min(left,order.volume_remain);
    cost += take*order.price;
    left -= take;
    if (!left) break;
  }
  return left===0 ? cost : null;
}
function plexProgress(plan, balances, earned, now=Date.now()) {
  const cost=plexCost(plan.quantity);
  const valid = cost!=null && balances.count===balances.connected && balances.count>0;
  const deficit = valid ? Math.max(0,cost-balances.total) : null;
  const schedule=Array.isArray(plan.schedule)?plan.schedule:[];
  const result={price:book?.orders[0].price,time:book?.time,cost,deficit,earned,goal:null,remaining:null,surplus:null};
  if (!valid || earned==null || !schedule.length ||
      schedule.some(p=>!Number.isSafeInteger(p?.expiry)||p.expiry<=0||!Number.isSafeInteger(p.units)||p.units<=0)) return result;
  const today=eveDayStart(now);
  let units=0,goal=0;
  // Each deadline must cover every purchase up to that date using the same starting balance.
  for (const {expiry,units:count} of [...schedule].sort((a,b)=>a.expiry-b.expiry)) {
    units+=count;
    const requiredCost=plexCost(units);
    if (requiredCost==null) return {...result,shortBook:true};
    const days=Math.max(1,Math.round((expiry-today)/dayMs));
    const daily=Math.ceil((requiredCost-balances.total+earned)/days);
    if (expiry<=today) result.dueNow=Math.max(0,requiredCost-balances.total);
    if (daily>goal || (daily===goal && result.deadline===expiry)) {
      goal=daily;
      Object.assign(result,{deadline:expiry,requiredUnits:units,requiredCost});
    }
  }
  const remaining = Math.max(0,goal-earned);
  const surplus = goal==null ? null : Math.max(0,earned-goal);
  return {...result,goal,remaining,surplus};
}
let overlayRevision = 0, overlayFetching = false;
const bountyIntervalMs = 20 * 60 * 1000;

function nextBountyTick(anchor) {
  // Keep the first deadline separate from the rolling estimate.
  return anchor ? anchor + bountyIntervalMs : 0;
}

function tickAnchor(latest, manual, correction) {
  if (!correction) return Math.max(latest, manual);
  const {paidAt,knownAt,exact} = correction;
  // A minute copied from the game can be refined by a delayed journal row.
  if (!exact && Math.floor(latest/60000) === Math.floor(paidAt/60000)) return latest;
  // Preserve deliberate corrections to already visible rows, even across restarts.
  return latest > Math.max(paidAt,knownAt) ? latest : paidAt;
}

function fleetBountyTick(payouts, manualAnchors, correction) {
  const entries = Object.values(payouts);
  const latest = Math.max(0, ...entries.map(payout => payout.paidAt));
  const next = nextBountyTick(tickAnchor(latest, Math.max(0,...manualAnchors), correction));
  const now = Date.now();
  const projectedNext = next && now >= next
    ? next + (Math.floor((now-next)/bountyIntervalMs)+1)*bountyIntervalMs : next;
  if (!latest) return {next,projectedNext};
  const minute = Math.floor(latest / 60000);
  const last = entries.filter(payout => Math.floor(payout.paidAt / 60000) === minute)
    .reduce((sum,payout) => sum + payout.last,0);
  return {last,next,projectedNext,paidAt:latest};
}

function configureOverlay(payload) {
  const validTime = time => Number.isSafeInteger(time) && time > 0 && time <= Date.now();
  const ids = [...new Set((Array.isArray(payload.ids) ? payload.ids : [])
    .filter(id => typeof id === 'string' && /^\d+$/.test(id)))].slice(0,50);
  const start = validTime(payload.start) ? payload.start : null;
  const end = validTime(payload.end) && start && payload.end >= start ? payload.end : null;
  const anchors = Object.fromEntries([...pilots.keys()].flatMap(id => {
    const time = payload.anchors?.[id];
    return validTime(time) ? [[id,time]] : [];
  }));
  const {id,savedAt} = payload.correction ?? {};
  const correction = anchors[id] && validTime(savedAt) && savedAt >= anchors[id]
    ? {id,savedAt,paidAt:anchors[id],
       knownAt:validTime(payload.correction.knownAt) ? payload.correction.knownAt : 0,
       exact:payload.correction.exact ?? (anchors[id] % 60000 !== 0)} : null;
  overlayConfig = {ids,start,end,anchors,correction,plan:payload.plan ?? {},lang:['en','zh'].includes(payload.lang)?payload.lang:'ru'};
  overlayRevision++;
  overlayConfig.sites=payload.sites;
  overlayState = {...overlayState,selected:ids.map(id=>pilots.get(id)?.name).filter(Boolean),
    payouts:end || !start ? {} : overlayState.payouts};
  if (typeof payload.show === 'boolean') {overlayEnabled = payload.show; overlayCommand++;}
  void refreshOverlay();
}
async function refreshOverlay() {
  if (overlayFetching || (!overlayConfig.ids.length && !overlayConfig.plan.requestPrice)) return;
  overlayFetching = true;
  const revision = overlayRevision, {ids,start,end} = overlayConfig;
  if (overlayConfig.plan.requestPrice) void plexBook().catch(()=>{});
  try {
    const now=Date.now();
    const today=eveDayStart(now);
    const until = end ?? now;
    const selected = ids.map(id=>pilots.get(id)).filter(Boolean);
    const connected = [...pilots.values()];
    const previous = overlayState.payouts ?? {};
    const [balances, ...results] = await Promise.all([
      balanceReport(),
      ...connected.map(async pilot => {
        try {
          const since = Math.min(today,start ?? today, until - 3600000);
          const report = await journal(pilot, since);
          let earned = 0, daily = 0;
          let latest = -Infinity, last = 0;
          for (const entry of report.entries) {
            const time = Date.parse(entry.date);
            if (['bounty_prizes','ess_escrow_transfer'].includes(entry.kind)) {
              if (start && time>=start && time<=until) earned+=entry.amount;
              if (time>=today && time<=now) daily+=entry.amount;
            }
            if (entry.kind !== 'bounty_prizes' || !Number.isFinite(time) || time > until) continue;
            const minute = Math.floor(time / 60000);
            const latestMinute = Math.floor(latest / 60000);
            if (minute < latestMinute) continue;
            if (minute > latestMinute) last = 0;
            latest = Math.max(latest,time);
            last += entry.amount;
          }
          return {daily:report.complete ? daily : null,earned:report.complete ? earned : null,payout:Number.isFinite(latest) ? {last,paidAt:latest} : null};
        } catch {return {earned:null,payout:previous[pilot.id] ?? null};}
      })
    ]);
    if (revision !== overlayRevision) return;
    overlayState = {
      selected:selected.map(pilot=>pilot.name),
      sessionStart:start,sessionEnd:end,
      today,daily:results.every(r=>r?.daily!=null) ? results.reduce((sum,r)=>sum+r.daily,0) : null,
      earned:!start ? 0 : results.every(r=>r?.earned!=null) ? results.reduce((sum,r)=>sum+r.earned,0) : null,
      payouts:Object.fromEntries(connected.flatMap((pilot,i)=>results[i]?.payout && pilots.has(pilot.id) ? [[pilot.id,results[i].payout]] : [])),
      total:balances.total,hasData:balances.count>0,balanceCount:balances.count,balanceConnected:balances.connected
    };
    currentProgress();
  } finally {
    overlayFetching = false;
    if (revision !== overlayRevision) void refreshOverlay();
  }
}
setInterval(() => {void refreshOverlay();},60000).unref();
http.createServer(async(req,res)=>{
  const json=(data,status=200)=>res.writeHead(status,{'Content-Type':'application/json; charset=utf-8'}).end(JSON.stringify(data));
  if (req.headers.host !== new URL(origin).host) { res.writeHead(403).end(); return; }
  res.setHeader('Cache-Control','no-store');
  res.setHeader('Referrer-Policy','no-referrer');
  res.setHeader('X-Content-Type-Options','nosniff');
  const url = new URL(req.url,origin);
  const redirect = target => res.writeHead(303,{Location:target}).end();
  if (['/overlay','/window'].includes(url.pathname) && req.method === 'POST' && req.headers.origin === origin &&
      req.headers['content-type'] === 'application/json') {
    try {
      let body = '';
      for await (const chunk of req) {
        body += chunk;
        if (body.length > 16384) {json({ok:false},413);return;}
      }
      const payload = JSON.parse(body);
      if (url.pathname === '/window') {
        const {width,height,x,y} = payload ?? {};
        if (!Number.isInteger(width) || !Number.isInteger(height) ||
            width<200 || height<150 || width>16000 || height>16000) {json({ok:false},400);return;}
        windowWrites = windowWrites.catch(()=>{}).then(async () => {
          await fs.mkdir(path.dirname(windowSettings),{recursive:true});
          const temporary = windowSettings+'.new';
          await fs.writeFile(temporary,JSON.stringify({width,height,x:Number.isInteger(x) ? x : undefined,y:Number.isInteger(y) ? y : undefined}));
          await fs.rename(temporary,windowSettings);
        });
        await windowWrites;
      }
      else if (payload && Array.isArray(payload.ids)) configureOverlay(payload);
      else {json({ok:false},400);return;}
      json({ok:true});
    } catch {json({ok:false},400);}
    return;
  }
  if(req.method!=='GET' || (['cross-site','same-site'].includes(req.headers['sec-fetch-site']) && !['/', '/oauth/callback'].includes(url.pathname))) {
    res.writeHead(403).end();return;
  }
  try {
    if(url.pathname==='/') {
      const page = await fs.readFile(pageUrl);
      res.writeHead(200,{'Content-Type':'text/html; charset=utf-8'}).end(page);
      return;
    }
    if(url.pathname==='/overlay') {
      const {start,end,anchors} = overlayConfig;
      const {payouts = {}, ...status} = overlayState;
      const connectedPayouts = Object.fromEntries(Object.entries(payouts).filter(([id]) => pilots.has(id)));
      const active = start && !end;
      const fleetTick = active ? fleetBountyTick(connectedPayouts,Object.values(anchors),overlayConfig.correction) : {next:0};
      const pilotPayouts = Object.fromEntries(overlayConfig.ids.flatMap(id => {
        const name = pilots.get(id)?.name;
        if (!name) return [];
        const payout = connectedPayouts[id];
        const anchor = tickAnchor(payout?.paidAt ?? 0, anchors[id] ?? 0, overlayConfig.correction?.id === id ? overlayConfig.correction : null);
        return [[name,{...payout,next:active ? nextBountyTick(anchor) : 0}]];
      }));
      const plex=currentProgress();
      const sites=siteStats(overlayConfig,[...pilots.keys()].map(String),plex.remaining);
      json({...status,sites,lang:overlayConfig.lang??'ru',plex,fleetTick,payouts:pilotPayouts,command:overlayCommand,enabled:overlayEnabled});
      return;
    }
    if(url.pathname==='/vault-status') {json({warning:vaultWarning});return;}
    if(url.pathname==='/pilots') {json([...pilots.values()].map(({id,name,scopes})=>({id,name,mining:scopes.includes(miningScope)})));return;}
    if(url.pathname==='/authorize') {
      const clientId=url.searchParams.get('client')??'';
      if(!/^[a-zA-Z0-9_-]{10,100}$/.test(clientId)) throw Error('Укажи Client ID приложения EVE');
      for(const [state,p] of pending)if(p.expiry<Date.now())pending.delete(state);
      const state=randomBytes(32).toString('base64url'), verifier=randomBytes(32).toString('base64url');
      pending.set(state,{clientId,verifier,mining:url.searchParams.has('mining'),expiry:Date.now()+600000});
      const query=new URLSearchParams({response_type:'code',client_id:clientId,redirect_uri:callback,scope:url.searchParams.has('mining') ? scope+' '+miningScope : scope,state,code_challenge:createHash('sha256').update(verifier).digest('base64url'),code_challenge_method:'S256',prompt:'login'});
      redirect(issuer+'/v2/oauth/authorize/?'+query);return;
    }
    if(url.pathname==='/oauth/callback') {
      const state=url.searchParams.get('state'), auth=pending.get(state); pending.delete(state);
      try {
        if(!auth || auth.expiry<Date.now()) throw Error('Срок запроса входа истёк');
        if(url.searchParams.get('error') === 'invalid_scope' && auth.mining) {
          throw Error('EVE SSO отклонил доступ к добыче. Проверь разрешение esi-industry.read_character_mining.v1 в настройках приложения с этим Client ID.');
        }
        if(!url.searchParams.get('code')) throw Error('Вход отменён или EVE SSO отклонил запрос');
        const p=await token({grant_type:'authorization_code',code:url.searchParams.get('code'),code_verifier:auth.verifier,redirect_uri:callback},auth.clientId);
        pilots.set(p.id,p); walletCache.clear(); await savePilots(); redirect('/?connected=1');
      } catch(error) {redirect('/?error='+encodeURIComponent(error.message));}
      return;
    }
    if(url.pathname==='/disconnect') {pilots.delete(url.searchParams.get('id')); walletCache.clear();await savePilots();json({ok:true});return;}
    if(url.pathname==='/mining') {
      const from=url.searchParams.get('from'), to=url.searchParams.get('to');
      const valid = date => /^\d{4}-\d{2}-\d{2}$/.test(date ?? '') &&
        Number.isFinite(Date.parse(date)) && new Date(date).toISOString().slice(0,10) === date;
      if (!valid(from) || !valid(to) || from>to) throw Error('Выбери корректный период добычи');
      json(await miningReport(from,to));return;
    }
    if(url.pathname==='/balances') {json(await balanceReport());return;}
    if(url.pathname==='/wallet') {
      const since=Number(url.searchParams.get('since'));
      if(!Number.isFinite(since) || since<Date.now()-31*86400000 || since>Date.now())throw Error('Выбери начало за последние 31 день');
      const results=[];
      for(const pilot of pilots.values()){
        try {
          results.push(await journal(pilot,since));
        } catch(e) {results.push({id:pilot.id,name:pilot.name,error:e.message});}
      }
      currentProgress();
      const now=Date.now();
      json({readAt:new Date(now).toISOString(),pilots:results,retryWalletAt,goalWarning,days:dailyHistory(results,since,now)});return;
    }
    json({error:'Не найдено'},404);
  } catch(error){json({error:error.message},400);}
}).listen(port,'127.0.0.1',()=>console.log(origin+'/'));
