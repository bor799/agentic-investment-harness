'use strict';
const fs=require('node:fs');
const path=require('node:path');
const os=require('node:os');
const http=require('node:http');
const https=require('node:https');
const tls=require('node:tls');
const readline=require('node:readline');
const {instruments,parseCboeCsv,parseFredCsv}=require('../market.js');
// Reuse only these two keys from the existing local research connector.
// Never expose them through RPC, browser storage, logs, or the package.
/* v2.0.4 凭证发现（按下述顺序取第一个齐全的来源）：
 * 1) 进程环境变量 ALPACA_API_KEY / ALPACA_API_SECRET；
 * 2) 规范配置文件 ~/.config/research-desk/alpaca.env（旧下载目录已不存在后的长期位置）；
 * 3) 旧 ingest 项目既有位置（向后兼容，命中即用）。
 * 候选全部落空时，错误信息写明规范路径与已探测位置，便于一次性自助恢复。 */
const CREDENTIAL_FILES=[
  ['.config','research-desk','alpaca.env'],
  ['Downloads','jnk spy','spy_jnk_data_ingestion_v1','.env'],
  ['Downloads','spy_jnk_data_ingestion_v1','.env'],
  ['Documents','jnk spy','spy_jnk_data_ingestion_v1','.env'],
];
function parseEnvText(text){
  const values={};
  for(const line of String(text||'').split(/\r?\n/)){
    const m=line.match(/^\s*(?:export\s+)?(ALPACA_API_KEY|ALPACA_API_SECRET)\s*=\s*(.*)$/);
    if(!m)continue;
    let v=m[2].trim();
    if(v[0]==='"'||v[0]==="'"){const end=v.indexOf(v[0],1);if(end>0)v=v.slice(1,end);}
    else v=v.replace(/\s+#.*$/,'').trim();
    values[m[1]]=v;
  }
  return values;
}
function alpacaHeaders(values){
  if(!values.ALPACA_API_KEY||!values.ALPACA_API_SECRET)throw new Error('Alpaca 配置缺少 ALPACA_API_KEY 或 ALPACA_API_SECRET');
  return {'APCA-API-KEY-ID':values.ALPACA_API_KEY,'APCA-API-SECRET-KEY':values.ALPACA_API_SECRET};
}
function credentials({env=process.env,homedir=os.homedir()}={}){
  try{return alpacaHeaders({ALPACA_API_KEY:env.ALPACA_API_KEY,ALPACA_API_SECRET:env.ALPACA_API_SECRET});}
  catch(_){/* 环境变量缺项时继续探测配置文件 */}
  const attempts=[];
  for(const parts of CREDENTIAL_FILES){
    const file=path.join(homedir,...parts);
    let text;
    try{text=fs.readFileSync(file,'utf8');}
    catch(e){attempts.push(file.replace(homedir,'~')+'（'+(e.code||'不可读')+'）');continue;}
    try{return alpacaHeaders(parseEnvText(text));}
    catch(e){attempts.push(file.replace(homedir,'~')+'（缺键）');}
  }
  throw new Error('未找到 Alpaca 只读凭证。请把含 ALPACA_API_KEY=… 与 ALPACA_API_SECRET=… 两行的文件放到 ~/.config/research-desk/alpaca.env（或设同名环境变量）后重试。已探测：'+attempts.join('；'));
}
/* 分块取日线：每块 ≤12 个标的，避免单响应超 10000 bar 上限。
 * 熔断：第一块 raw+adjustment 全部失败视为连接不可用，立即放弃剩余块（缺项由 main.js 保留旧缓存）。
 * v2.0.4 行情 feed 增加 fallback：仅当日线（end=UTC 当日零点）通常在免费档授权内；
 * 若账户订阅拒绝 SIP（2026-09-05 历史错误：subscription does not permit querying
 * recent SIP data），按 sip → delayed_sip → iex 顺序整轮重试，标签如实标注口径。 */
const FEEDS=[
  {id:'sip',label:'Alpaca SIP',note:'Alpaca SIP 日线；保守排除 UTC 当天未核验收盘的 bar。不是实时盘口；数据可用不代表市场安全。'},
  {id:'delayed_sip',label:'Alpaca 延迟SIP（约15分钟）',note:'Alpaca delayed_sip 日线（官方 15 分钟延迟口径）；保守排除 UTC 当天未核验收盘的 bar。不是实时盘口。'},
  {id:'iex',label:'Alpaca IEX',note:'Alpaca IEX 日线（仅覆盖 IEX 交易所成交，趋势参考）；保守排除 UTC 当天未核验收盘的 bar。不是实时盘口。'},
];
function feedBlocked(e){return /HTTP 40[13]\b|subscription|not permitted|forbidden|authorized/i.test(String(e&&e.message||e));}
async function getBars(adjustment,headers,now,symbols,startDays,feed){
  const params=new URLSearchParams({symbols:symbols.join(','),timeframe:'1Day',start:new Date(now-startDays*86400000).toISOString(),end:new Date(now).toISOString().slice(0,10)+'T00:00:00Z',adjustment,feed,sort:'asc',limit:'10000'});
  const body=await httpsText('https://data.alpaca.markets/v2/stocks/bars?'+params,{headers,timeoutMs:10000});
  const payload=JSON.parse(body);
  if(payload.next_page_token || !payload.bars)throw new Error('Alpaca 行情响应不完整');
  return payload.bars;
}
function chunk(list,size){const out=[];for(let i=0;i<list.length;i+=size)out.push(list.slice(i,i+size));return out;}
/* v2.0.4 增量取数：params={symbols?, starts?, rawWindowDays?}
 * - starts[symbol]＝持久库该标的最后日期往回的增量起始日；未给出的标的取全窗口（≈三年）。
 * - rawWindowDays：未复权收盘指标窗口（现价/MA50距离/63日回撤/RV20），对所有标的统一。
 * 返回 bars 原始数组，由 main.js 与持久库序列合并后统一计算指标；本 worker 不做拼接。
 * 兼容旧调用：refresh(['SPY',...]) 或 refresh() 仍等于全窗口。 */
async function refresh(params){
  const options=(params&&typeof params==='object'&&!Array.isArray(params))?params:{symbols:Array.isArray(params)?params:undefined};
  const symbolFilter=Array.isArray(options.symbols)?options.symbols:null;
  const starts=(options.starts&&typeof options.starts==='object')?options.starts:{};
  const rawWindowDays=Math.min(Math.max(Number(options.rawWindowDays)||110,30),1100);
  const headers=credentials(),now=Date.now();
  const fetchable=instruments.filter(x=>x.kind!=='volatility'&&(!symbolFilter||symbolFilter.includes(x.symbol)));
  const startDaysOf=sym=>{
    const s=starts[sym];
    if(s){const t=Date.parse(String(s)+'T00:00:00Z');if(Number.isFinite(t))return Math.max(2,Math.min(1100,Math.ceil((now-t)/86400000)+1));}
    return 1100;
  };
  const adjustedGroups=new Map();
  for(const item of fetchable){
    const d=startDaysOf(item.symbol);
    if(!adjustedGroups.has(d))adjustedGroups.set(d,[]);
    adjustedGroups.get(d).push(item.symbol);
  }
  const rawChunks=chunk(fetchable.map(x=>x.symbol),12);
  let feedDef=null,raw=null,adjusted=null,firstError=null;
  for(let fi=0;fi<FEEDS.length;fi++){
    feedDef=FEEDS[fi];
    const r={},a={};
    /* raw 指标窗口：统一近 rawWindowDays；首块失败决定连接/订阅处置 */
    let rawFailed=false;
    for(let gi=0;gi<rawChunks.length;gi++){
      try{Object.assign(r,await getBars('raw',headers,now,rawChunks[gi],rawWindowDays,feedDef.id));}
      catch(e){if(gi===0){rawFailed=true;firstError=firstError||e;}break;}
    }
    if(rawFailed){
      if(fi<FEEDS.length-1&&feedBlocked(firstError))continue;
      throw new Error('本机 Alpaca 连接不可用（'+firstError.message+'）');
    }
    /* adjusted：按起始天数分组批量取；首个成功响应前的失败视为整轮失败（换 feed 或抛错），
     * 已取到数据后的组失败保留部分结果，缺项由 main.js 保留上次缓存。 */
    let adjustedFailed=false;
    outer:
    for(const [d,syms] of adjustedGroups){
      for(const g of chunk(syms,12)){
        try{Object.assign(a,await getBars('all',headers,now,g,d,feedDef.id));}
        catch(e){
          if(!Object.keys(a).length){
            firstError=firstError||e;
            if(fi<FEEDS.length-1&&feedBlocked(e)){adjustedFailed=true;break outer;}
            throw new Error('本机 Alpaca 连接不可用（'+e.message+'）');
          }
          break outer;/* 已有部分数据：停止本轮 adjusted，保留已取 */
        }
      }
    }
    if(adjustedFailed)continue;
    raw=r;adjusted=a;break;
  }
  if(!raw)throw new Error('本机 Alpaca 各行情 feed 均被订阅拒绝（已尝试 '+FEEDS.map(f=>f.id).join('→')+'）'+(firstError?'：'+firstError.message:''));
  const quotes=[];
  for(const item of fetchable){
    const bars=raw[item.symbol]||[];
    if(!bars.length)continue;/* 本轮该标的无新数据：main.js 保留上次缓存并标陈旧 */
    quotes.push({symbol:item.symbol,label:item.label,kind:item.kind,currency:'USD',
      raw:bars.map(b=>({date:String(b.t).slice(0,10),close:b.c,t:Date.parse(b.t)/1000})),
      adjusted:(adjusted[item.symbol]||[]).map(b=>({date:String(b.t).slice(0,10),value:b.c,t:Date.parse(b.t)/1000})),
      provider:feedDef.label,sourceUrl:'https://docs.alpaca.markets/reference/stockbars',freshnessNote:feedDef.note});
  }
  if(!quotes.length)throw new Error('Alpaca 未返回任何已完成日线');
  return {quotes,feed:feedDef.id,provider:feedDef.label};
}
/* ---- 指数与宏观 CSV：本机代理优先，直连兜底 ----
 * CBOE/FRED 在本机网络下直连常被重置或超时；节点进程有本机权限，
 * 经既有代理（127.0.0.1:7897，与 twitter CLI 同源）建立 CONNECT 隧道。
 * 所有路径都有硬超时，保证单源失败不拖垮整轮刷新。 */
const LOCAL_PROXY={host:'127.0.0.1',port:7897};
function connectViaProxy(hostname,{connectTimeoutMs=5000}={}){
  return new Promise((resolve,reject)=>{
    const req=http.request({host:LOCAL_PROXY.host,port:LOCAL_PROXY.port,method:'CONNECT',path:hostname+':443',timeout:connectTimeoutMs});
    req.on('connect',(resp,socket)=>{ resp.statusCode===200 ? resolve(socket) : (socket.destroy(), reject(new Error('代理 CONNECT 失败 HTTP '+resp.statusCode))); });
    req.on('timeout',()=>{try{req.destroy(new Error('代理连接超时'));}catch(_){}});
    req.on('error',e=>reject(e));
    req.end();
  });
}
function getOverSocket(url,tlsSocket,timeoutMs,headers){
  return new Promise((resolve,reject)=>{
    let settled=false;
    const guard=setTimeout(()=>{ if(!settled){settled=true;try{tlsSocket.destroy();}catch(_){} reject(new Error('请求超时('+timeoutMs+'ms)'));} },timeoutMs);
    const done=(err,body)=>{ if(!settled){settled=true;clearTimeout(guard);try{tlsSocket.destroy();}catch(_){} err?reject(err):resolve(body);} };
    const req=https.get(url,{headers,createConnection:()=>tlsSocket,servername:new URL(url).hostname},resp=>{
      if(resp.statusCode!==200){resp.resume();done(new Error('HTTP '+resp.statusCode));return;}
      let body='';resp.setEncoding('utf8');
      resp.on('data',c=>{body+=c;if(body.length>3000000)done(new Error('响应超限'));});
      resp.on('end',()=>done(null,body));
      resp.on('error',e=>done(e));
    });
    req.on('timeout',()=>done(new Error('请求超时('+timeoutMs+'ms)')));
    req.on('error',e=>done(e));
    tlsSocket.on('error',e=>done(e));
  });
}
function httpsText(url,{timeoutMs=12000,proxyConnectMs=5000,headers}={}){
  const target=new URL(url);
  /* 部分站点（fred.stlouisfed.org）会按 TLS 指纹拦 Node 的握手后请求（握手上、响应永远不来），
   * 系统 curl 的指纹可正常通过；cdn-api.cboe.com 则是 Node 直连可靠、代理隧道反而返回坏响应。
   * 因此按主机选首选通道，任何通道失败都继续降级，最终错误带全部尝试便于定位。 */
  const HOST_ORDER={
    'fred.stlouisfed.org':['curl','proxy','direct'],
    'cdn-api.cboe.com':['direct','curl','proxy'],
  };
  const order=HOST_ORDER[target.hostname]||['direct','curl','proxy'];
  /* 不注入浏览器 UA：实测「声称 Chrome 但 TLS 指纹是 Node/curl」会被 WAF 判机器人——
   * FRED 对该组合静默断流、CBOE 回 200 挑战页；纯默认身份反而全部 200（2026-12-07 实测）。 */
  const uaHeaders=headers||{};
  const direct=()=>new Promise((resolve,reject)=>{
    const req=https.get(url,{headers:uaHeaders,servername:target.hostname,timeout:timeoutMs},resp=>{
      if(resp.statusCode!==200){resp.resume();reject(new Error('HTTP '+resp.statusCode));return;}
      let body='';resp.setEncoding('utf8');
      resp.on('data',c=>{body+=c;if(body.length>3000000)req.destroy(new Error('响应超限'));});
      resp.on('end',()=>resolve(body));
      resp.on('error',e=>reject(e));
    });
    req.on('timeout',()=>{try{req.destroy(new Error('请求超时('+timeoutMs+'ms)'));}catch(_){}});
    req.on('error',e=>reject(e));
  });
  const viaCurl=()=>new Promise((resolve,reject)=>{
    const args=['-sS','--fail','--location','--http1.1','--max-time',String(Math.max(5,Math.ceil((timeoutMs+3000)/1000)))];
    for(const [k,v] of Object.entries(uaHeaders))args.push('-H',k+': '+v);
    args.push(url);
    (0,require('node:child_process').execFile)('curl',args,{timeout:timeoutMs+8000,maxBuffer:12e6,encoding:'utf8'},(e,stdout,stderr)=>{
      if(e){
        const msg=String((stderr||'')+' '+(e.message||'')).trim().split('\n').pop()||'curl 失败';
        reject(new Error(/^curl: \((\d+)\)/.test(msg)?'curl '+msg.slice(6,22).trim():'curl '+msg.slice(0,140)));
        return;
      }
      resolve(String(stdout));
    });
  });
  const viaProxy=async()=>{
    const raw=await connectViaProxy(target.hostname,{connectTimeoutMs:proxyConnectMs});
    const sock=tls.connect({socket:raw,servername:target.hostname});
    sock.setTimeout(timeoutMs,()=>{try{sock.destroy(new Error('TLS 超时'));}catch(_){}});
    return getOverSocket(url,sock,timeoutMs+2000,uaHeaders);
  };
  const legs={direct,curl:viaCurl,proxy:viaProxy};
  return (async()=>{
    const attempts=[];
    for(const leg of order){
      try{return await legs[leg]();}
      catch(error){attempts.push(leg+'：'+String(error.message||error).slice(0,120));}
    }
    throw new Error(attempts.join('；'));
  })();
}
const CBOE={
  VIX:{url:'https://cdn-api.cboe.com/api/global/us_indices/daily_prices/VIX_History.csv',label:'VIX · 隐含波动率',unit:'点'},
  VIX3M:{url:'https://cdn-api.cboe.com/api/global/us_indices/daily_prices/VIX3M_History.csv',label:'VIX3M · 三月隐含波动率',unit:'点'},
  VVIX:{url:'https://cdn-api.cboe.com/api/global/us_indices/daily_prices/VVIX_History.csv',label:'VVIX · 波动率的波动率',unit:'点'}
};
const FRED={
  DGS10:{url:'https://fred.stlouisfed.org/graph/fredgraph.csv?id=DGS10',label:'美债 10 年名义利率',unit:'%'},
  DFII10:{url:'https://fred.stlouisfed.org/graph/fredgraph.csv?id=DFII10',label:'美债 10 年实际利率',unit:'%'},
  BAMLH0A0HYM2:{url:'https://fred.stlouisfed.org/graph/fredgraph.csv?id=BAMLH0A0HYM2',label:'ICE BofA 高收益利差',unit:'%'},
  DTWEXBGS:{url:'https://fred.stlouisfed.org/graph/fredgraph.csv?id=DTWEXBGS',label:'广义贸易加权美元指数',unit:'指数'}
};
async function fetchIndices(){
  const errors=[],indices=[],macro=[];
  const cutoff=new Date(Date.now()-1100*86400000).toISOString().slice(0,10);
  const jobs=[];
  for(const [key,def] of Object.entries(CBOE)){
    jobs.push(httpsText(def.url,{timeoutMs:30000}).then(text=>{
      const parsed=parseCboeCsv(text,key);
      indices.push({key,...def,rows:parsed.rows.filter(r=>r.date>=cutoff),bad:parsed.bad});
    }).catch(e=>errors.push({source:'CBOE '+key,error:String(e.message||e).slice(0,160)})));
  }
  for(const [key,def] of Object.entries(FRED)){
    jobs.push(httpsText(def.url,{timeoutMs:30000}).then(text=>{
      const parsed=parseFredCsv(text,key);
      macro.push({key,...def,rows:parsed.rows.filter(r=>r.date>=cutoff),bad:parsed.bad});
    }).catch(e=>errors.push({source:'FRED '+key,error:String(e.message||e).slice(0,160)})));
  }
  await Promise.all(jobs);
  return {indices,macro,errors};
}
/* 宿主的 Node 运行时包装器把本文件作为模块 require 进来，process.stdin 被替换为宿主
 * 喂给的虚拟流；因此服务必须在模块加载时无条件启动，不能用 require.main === module
 * 守卫（被 require 时该判断恒为假，v2.0.0 曾因此整条 Node 通道静默超时）。
 * 测试进程用 DESK_NODE_TEST=1 跳过服务启动。 */
if(process.env.DESK_NODE_TEST!=='1'){
  process.stderr.write('[research-desk worker] up node='+process.version+' pid='+process.pid+'\n');
  readline.createInterface({input:process.stdin}).on('line',async line=>{
    let m;try{m=JSON.parse(line);}catch(_){return;}
    if(m.id==null)return;
    const reply=(ok,result)=>process.stdout.write(JSON.stringify({jsonrpc:'2.0',id:m.id,...(ok?{result}:{error:{code:-32000,message:result}})})+'\n');
    process.stderr.write('[research-desk worker] req '+m.method+'\n');
    try{
      if(m.method==='ping')reply(true,{pong:true,node:process.version,ts:Date.now()});
      else if(m.method==='market.refresh')reply(true,await refresh(m.params));
      else if(m.method==='market.indices')reply(true,await fetchIndices());
      else if(m.method==='night.files')reply(true,await nightFiles());
      else if(m.method==='backtest.ping')reply(true,await require('./backtest.cjs').ping());
      else if(m.method==='backtest.daily')reply(true,await require('./backtest.cjs').runDaily(m.params));
      else if(m.method==='backtest.wf')reply(true,await require('./backtest.cjs').runWf(m.params));
      else reply(false,'未知工作台方法');
    }catch(e){reply(false,e.code==='ENOENT'?'未找到已有 Alpaca 本机配置':e.message);}
  });
}
/* 夜间固定搬运：跑宿主上两个既有的确定性脚本（宏观序列、到期扫描），把产物原样交给 main.js 入库。
 * 只读、不判断、不改任何文件；两步各自成败，整体不抛错。路径只写在这一处。 */
const NIGHT_ROOT='/Users/murphy/Documents/Obsidian Vault/兴趣领域/股票投资';
const EXPIRY_PY="import sys,json,datetime\nfrom pathlib import Path\nsys.path.insert(0,'90_AUTOMATION/PIPELINES')\nimport investment_monitor as m\nd=datetime.date(int(sys.argv[1][:4]),int(sys.argv[1][5:7]),int(sys.argv[1][8:]))\nprint('@@'+json.dumps(m.state_expiry_scan(Path('.'),d),ensure_ascii=False))";
function runPy(args,{timeoutMs=300000}={}){
  return new Promise(resolve=>{
    const {execFile}=require('node:child_process');
    execFile(process.env.DESK_PYTHON_BIN||'python3',args,{cwd:NIGHT_ROOT,timeout:timeoutMs,maxBuffer:8e6},(e,stdout,stderr)=>{
      resolve(e?{ok:false,error:String(stderr||e.message).trim().slice(-400)}:{ok:true,stdout:String(stdout)});
    });
  });
}
async function nightFiles(){
  const day=new Date(Date.now()+8*3600e3).toISOString().slice(0,10),ymd=day.replace(/-/g,'');
  const out={date:day,macro:null,expiry:null};
  const m=await runPy(['90_AUTOMATION/PIPELINES/desk_macro_collect.py']);
  if(!m.ok)out.macro={ok:false,error:m.error};
  else{
    try{
      const f=JSON.parse(fs.readFileSync(path.join(NIGHT_ROOT,'90_AUTOMATION','RUNTIME','DESK_STATE','macro-'+ymd+'.json'),'utf8'));
      out.macro={ok:true,fetched_at:f.fetched_at,series:f.series||[],errors:f.errors||[]};
    }catch(e){out.macro={ok:false,error:'读取宏观产物失败：'+e.message};}
  }
  const x=await runPy(['-c',EXPIRY_PY,day]);
  const line=x.ok?(x.stdout||'').split('\n').filter(l=>l.startsWith('@@')).pop():null;
  if(!line)out.expiry={ok:false,error:x.error||'到期扫描无输出'};
  else{try{out.expiry={ok:true,result:JSON.parse(line.slice(2))};}catch(e){out.expiry={ok:false,error:'到期扫描输出不是 JSON：'+e.message};}}
  return out;
}
module.exports={refresh,fetchIndices,nightFiles,parseEnvText,credentials,feedBlocked,FEEDS};
